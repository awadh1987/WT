"""
Multi-Tenant Water Trucking SaaS ERP — FastAPI Application.
- TenantMiddleware resolves Host / X-Forwarded-Host -> Redis -> platform master DB -> isolated tenant_<slug> session.
- BillingGateMiddleware enforces HTTP 402 on writes for suspended / post-grace tenants.
- Host-bound JWT & HttpOnly cookie authentication with strict RBAC isolation across
  tenant_admin / wac_admin (/api/admin/*), client / client_who (/api/client/*), and subcontractor (/api/subcontractor/*).
"""

from __future__ import annotations

import json
import os
import re
from datetime import date
from typing import Any, Optional

from fastapi import Body, Depends, FastAPI, File, Form, HTTPException, Query, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.middleware.base import BaseHTTPMiddleware

import comms_chat_webhooks_service as comms_svc
import data_control_service as dc_svc
import accounting_engine as acct_svc
import document_vault_service as doc_svc
import erp_service as svc
import excel_service as excel_svc
import universal_workbook_io as uni_wb
import idempotency as idem
import media_and_profile_service as media_svc
import onboarding_service as onboarding_svc
import platform_control_service as platform_svc
import workbooks_service as wb_svc
import wts_five_portal_service as wts
from auth import (
    COOKIE_NAME,
    authenticate_request_context,
    create_host_bound_token,
    decode_host_bound_token,
    extract_token_from_headers_and_cookies,
    normalize_host,
    normalize_role,
    verify_cookie_csrf,
)
from billing_gate import evaluate_billing_gate
from db_adapter import DBAdapter, ServiceError
from tenant_manager import ROOT_DOMAIN, tenant_manager
from tenant_provisioner import verify_password_scrypt

# ---------------------------------------------------------------------------
# FastAPI App & Safe Subdomain CORS (never wildcard * with credentials)
# ---------------------------------------------------------------------------

_IS_PRODUCTION = os.getenv("APP_ENV", os.getenv("NODE_ENV", "development")).strip().lower() == "production"

app = FastAPI(
    title="Multi-Tenant Water Trucking ERP API",
    version="3.1.0",
    description="Database-per-tenant PostgreSQL isolation, client/vendor-agnostic budgeting & invoicing, HTTP 402 billing gates, white-label branding, and strict portal RBAC.",
    docs_url=None if _IS_PRODUCTION else "/docs",
    redoc_url=None if _IS_PRODUCTION else "/redoc",
    openapi_url=None if _IS_PRODUCTION else "/openapi.json",
)

_escaped_root = re.escape(ROOT_DOMAIN)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=rf"^https?://(([a-z0-9-]+\.)?{_escaped_root}|([a-z0-9-]+\.)?localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=[
        "Authorization",
        "Content-Type",
        "X-Requested-With",
        "X-Forwarded-Host",
        "Idempotency-Key",
        "X-Request-ID",
    ],
    expose_headers=["X-Request-ID", "X-Idempotent-Replayed", "X-Billing-Warning"],
)


@app.exception_handler(ServiceError)
async def service_error_handler(_request: Request, exc: ServiceError):
    req_id = idem.get_current_request_id()
    headers = dict(exc.headers or {})
    if req_id:
        headers["X-Request-ID"] = req_id
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail, "request_id": req_id or None, **(exc.extra or {})},
        headers=headers,
    )


@app.exception_handler(HTTPException)
async def http_exception_handler(_request: Request, exc: HTTPException):
    req_id = idem.get_current_request_id()
    headers = dict(exc.headers or {})
    if req_id:
        headers["X-Request-ID"] = req_id
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail, "request_id": req_id or None},
        headers=headers,
    )


# ---------------------------------------------------------------------------
# Middleware: Correlation ID + Tenant Resolution + Isolated Session + Billing Gate
# ---------------------------------------------------------------------------

class TenantAndBillingMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        req_id = idem.resolve_request_id(request.headers.get("x-request-id"))
        token_ctx = idem.REQUEST_ID_CTX.set(req_id)
        try:
            raw_host = request.headers.get("x-forwarded-host") or request.headers.get("host", "")
            clean_host = normalize_host(raw_host)
            request.state.request_id = req_id
            request.state.host = clean_host
            request.state.is_platform_root = True
            request.state.tenant = None
            request.state.tenant_db = None
            request.state.billing_warning = None

            path = request.url.path
            if path in ("/health", "/ready", "/docs", "/openapi.json", "/redoc"):
                resp = await call_next(request)
                resp.headers["X-Request-ID"] = req_id
                return resp

            try:
                is_root, tenant = tenant_manager.resolve_request_tenant(raw_host)
            except ServiceError as exc:
                return JSONResponse(
                    status_code=exc.status_code,
                    content={"detail": exc.detail, "request_id": req_id, **(exc.extra or {})},
                    headers={"X-Request-ID": req_id},
                )

            request.state.is_platform_root = is_root
            request.state.tenant = tenant

            if tenant is not None:
                tenant_db = tenant_manager.get_tenant_db(tenant["db_name"])
                request.state.tenant_db = tenant_db
                try:
                    response = await call_next(request)
                    response.headers["X-Request-ID"] = req_id
                    if request.state.billing_warning:
                        response.headers["X-Billing-Warning"] = request.state.billing_warning
                    return response
                finally:
                    if tenant_manager._custom_tenant_factory is None:
                        tenant_db.close()

            response = await call_next(request)
            response.headers["X-Request-ID"] = req_id
            return response
        finally:
            idem.REQUEST_ID_CTX.reset(token_ctx)


app.add_middleware(TenantAndBillingMiddleware)


def _run_idempotent(
    request: Request,
    response: Response,
    *,
    scope: str,
    endpoint: str,
    payload: Any,
    status_code: int,
    handler: Any,
    master_db: Optional[DBAdapter] = None,
) -> Any:
    raw_key = request.headers.get("idempotency-key")
    result, replayed = idem.execute_idempotent(
        idempotency_key=raw_key,
        scope=scope,
        endpoint=endpoint,
        payload=payload,
        status_code=status_code,
        handler=handler,
        master_db=master_db,
    )
    if replayed:
        response.headers["X-Idempotent-Replayed"] = "true"
    return result


# ---------------------------------------------------------------------------
# Dependencies: Tenant Context, Master DB, Role Guards
# ---------------------------------------------------------------------------

def get_master_db():
    db = tenant_manager.get_master_db()
    try:
        yield db
    finally:
        if tenant_manager._custom_master_factory is None:
            db.close()


def require_tenant_context(request: Request) -> tuple[dict[str, Any], DBAdapter]:
    if request.state.is_platform_root or request.state.tenant is None or request.state.tenant_db is None:
        raise HTTPException(status_code=400, detail="Tenant subdomain is required for this endpoint.")
    return request.state.tenant, request.state.tenant_db


ADMIN_ROLES = ("vendor_admin", "tenant_admin", "wac_admin")
CLIENT_ROLES = ("client_portal", "client", "client_who")
SUBCONTRACTOR_ROLES = ("subcontractor_portal", "subcontractor")
WATER_SOURCE_ROLES = ("water_source_portal",)
BENEFICIARY_ROLES = ("beneficiary_portal",)
ALL_PORTAL_ROLES = (
    "vendor_admin",
    "water_source_portal",
    "subcontractor_portal",
    "client_portal",
    "beneficiary_portal",
    "tenant_admin",
    "wac_admin",
    "client",
    "client_who",
    "subcontractor",
)


def require_roles(*allowed_roles: str):
    role_set = set(allowed_roles)

    def _dependency(request: Request) -> dict[str, Any]:
        tenant, tenant_db = require_tenant_context(request)
        try:
            actor = authenticate_request_context(
                method=request.method,
                headers=request.headers,
                cookies=request.cookies,
                incoming_host=request.state.host,
                tenant=tenant,
                allowed_roles=role_set,
                tenant_db=tenant_db,
            )
            gate = evaluate_billing_gate(tenant, method=request.method, path=request.url.path)
            request.state.billing_warning = gate.get("warning")
            return actor
        except ServiceError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail)

    return _dependency


# ---------------------------------------------------------------------------
# Pydantic v2 Schemas
# ---------------------------------------------------------------------------

class LoginRequest(BaseModel):
    email: str
    password: str
    mfa_code: Optional[str] = Field(default=None, max_length=16)
    selected_portal: Optional[str] = Field(default=None, max_length=48)


class BrandingUpdateRequest(BaseModel):
    display_name: str
    logo_url: Optional[str] = None
    favicon_url: Optional[str] = None
    primary_color: str = "#1B54B2"
    secondary_color: str = "#1E8FBC"
    accent_color: str = "#B88B00"
    dark_mode_default: bool = True
    invoice_prefix_client: str = "INV-CL-"
    invoice_prefix_sub: str = "INV-SUB-"
    tax_id: Optional[str] = None
    bank_details_json: Optional[dict[str, Any]] = None
    footer_text: Optional[str] = None
    support_email: Optional[str] = None
    support_phone: Optional[str] = None


class ClientCreateRequest(BaseModel):
    client_code: str
    client_name: str
    currency: str = "USD"
    default_frc_min_ppm: float = Field(0.20, ge=0, le=5.0)
    default_frc_max_ppm: float = Field(0.50, ge=0, le=5.0)
    status: str = "active"


class ClientUpdateRequest(BaseModel):
    client_code: Optional[str] = None
    client_name: Optional[str] = None
    currency: Optional[str] = None
    default_frc_min_ppm: Optional[float] = Field(None, ge=0, le=5.0)
    default_frc_max_ppm: Optional[float] = Field(None, ge=0, le=5.0)
    status: Optional[str] = None


class ContractCreateRequest(BaseModel):
    client_id: str
    contract_ref: str
    contract_name: str
    start_date: Optional[date] = None
    valid_until: Optional[date] = None
    annual_budget_cap_usd: Optional[float] = Field(None, ge=0)
    currency: str = "USD"
    is_locked: bool = True
    status: str = "active"


class SubcontractorCreateRequest(BaseModel):
    vendor_code: str
    vendor_name: str
    contact_person: Optional[str] = None
    phone: Optional[str] = None
    bank_details: Optional[dict[str, Any]] = None
    tax_id: Optional[str] = None
    status: str = "active"


class SubcontractorUpdateRequest(BaseModel):
    vendor_code: Optional[str] = None
    vendor_name: Optional[str] = None
    contact_person: Optional[str] = None
    phone: Optional[str] = None
    bank_details: Optional[dict[str, Any]] = None
    tax_id: Optional[str] = None
    status: Optional[str] = None


class FacilityCreateRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    name: str
    hub_fo: str
    hub_fo_other: Optional[str] = None
    destination: str
    client_id: Optional[str] = None
    contract_id: Optional[str] = None
    facility_code: Optional[str] = None
    governorate: Optional[str] = None
    district: Optional[str] = None
    category: Optional[str] = None
    assigned_rate_code: Optional[str] = None
    daily_target_m3: Optional[float] = Field(None, ge=0)
    monthly_cap_m3: Optional[float] = Field(None, ge=0)
    lta_rate_id: Optional[int] = None
    monthly_liters: int = Field(..., gt=0)
    duration_months: int = Field(..., gt=0)
    km_asphalt: Optional[float] = Field(None, ge=0)
    km_non_asphalt: Optional[float] = Field(None, ge=0)
    km_pumpy: Optional[float] = Field(None, ge=0)
    road_type_other: Optional[str] = None


class FacilityUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    name: Optional[str] = None
    hub_fo: Optional[str] = None
    hub_fo_other: Optional[str] = None
    destination: Optional[str] = None
    client_id: Optional[str] = None
    contract_id: Optional[str] = None
    facility_code: Optional[str] = None
    governorate: Optional[str] = None
    district: Optional[str] = None
    category: Optional[str] = None
    assigned_rate_code: Optional[str] = None
    daily_target_m3: Optional[float] = Field(None, ge=0)
    monthly_cap_m3: Optional[float] = Field(None, ge=0)
    lta_rate_id: Optional[int] = None
    monthly_liters: Optional[int] = Field(None, gt=0)
    duration_months: Optional[int] = Field(None, gt=0)
    km_asphalt: Optional[float] = Field(None, ge=0)
    km_non_asphalt: Optional[float] = Field(None, ge=0)
    km_pumpy: Optional[float] = Field(None, ge=0)
    road_type_other: Optional[str] = None
    is_active: Optional[bool] = None


class SubcontractorRateUpsertRequest(BaseModel):
    subcontractor_id: str
    facility_id: int
    client_id: Optional[str] = None
    contract_id: Optional[str] = None
    vendor_code: Optional[str] = None
    vendor_name: Optional[str] = None
    governorate: Optional[str] = None
    truck_plate: Optional[str] = None
    truck_capacity_m3: Optional[float] = Field(None, gt=0)
    cost_rate_usd: float = Field(0, ge=0)
    rate_type: str = "per_m3"
    water_cost_m3: float = Field(0, ge=0)
    asphalt_km_rate: float = Field(0, ge=0)
    non_asphalt_km_rate: float = Field(0, ge=0)
    pumpy_km_rate: float = Field(0, ge=0)


class DeliveryCreateRequest(BaseModel):
    facility_id: int
    delivery_date: date
    qty_liters: int = Field(..., ge=0)
    client_id: Optional[str] = None
    contract_id: Optional[str] = None
    subcontractor_id: Optional[str] = None
    vendor_code: Optional[str] = None
    vendor_name: Optional[str] = None
    planned_m3: float = Field(0, ge=0)
    delivered_m3: Optional[float] = Field(None, ge=0)
    trip_count: int = Field(1, ge=0)
    waybill_no: Optional[str] = None
    delivery_note_ref: Optional[str] = None
    truck_plate: Optional[str] = None
    driver_name: Optional[str] = None
    frc_mg_l: Optional[float] = Field(None, ge=0, le=5.0)
    frc_chlorine_ppm: Optional[float] = Field(None, ge=0, le=5.0)
    tanker_clean: bool = True
    pod_signed: bool = False
    remarks: Optional[str] = None


class DeliveryVerifyRequest(BaseModel):
    status: str  # Pending | Verified | Rejected
    remarks: Optional[str] = None


class ClientInvoiceGenerateRequest(BaseModel):
    period_start: date
    period_end: date
    client_id: Optional[str] = None
    contract_id: Optional[str] = None
    client_name: Optional[str] = None
    currency: Optional[str] = None
    fx_regime: Optional[str] = None
    facility_ids: Optional[list[int]] = None
    tax_usd: float = Field(0.0, ge=0)
    vat_or_fee_usd: float = Field(0.0, ge=0)
    due_date: Optional[date] = None
    notes: Optional[str] = None
    is_credit_adjustment: bool = False
    adjustment_reason: Optional[str] = None
    enforce_budget_cap: bool = False


class SubcontractorInvoiceSubmitRequest(BaseModel):
    period_start: date
    period_end: date
    client_id: Optional[str] = None
    contract_id: Optional[str] = None
    vendor_code: Optional[str] = None
    vendor_name: Optional[str] = None
    cert_no: Optional[str] = None
    billing_period: Optional[str] = None
    currency: Optional[str] = "USD"
    fx_regime: Optional[str] = None
    retention_usd: float = Field(0.0, ge=0)
    penalties_usd: float = Field(0.0, ge=0)
    advances_usd: float = Field(0.0, ge=0)
    require_pod_signed: bool = True
    due_date: Optional[date] = None
    waybill_bundle_url: Optional[str] = None
    notes: Optional[str] = None


class SubcontractorInvoiceReviewRequest(BaseModel):
    decision: str  # approved | rejected
    notes: Optional[str] = None


class InvoicePaymentCreateRequest(BaseModel):
    invoice_type: str  # client | subcontractor
    invoice_id: str
    amount_usd: Optional[float] = Field(default=None, gt=0)
    currency: str = "USD"
    fx_regime: Optional[str] = None
    amount_original: Optional[float] = Field(default=None, gt=0)
    payment_method: str
    payment_method_other: Optional[str] = None
    wallet_provider: Optional[str] = Field(default=None, max_length=80)
    sender_name: Optional[str] = Field(default=None, max_length=160)
    sender_phone_or_wallet_id: Optional[str] = Field(default=None, max_length=120)
    transfer_ref: Optional[str] = Field(default=None, max_length=150)
    exchange_office: Optional[str] = Field(default=None, max_length=150)
    reference_no: Optional[str] = None
    receipt_url: Optional[str] = None
    receipt_attachment_ref: Optional[str] = Field(default=None, max_length=500)
    receipt_mime: Optional[str] = Field(default=None, max_length=80)
    receipt_size_bytes: Optional[int] = Field(default=None, ge=0)
    confirm_duplicate_ref: bool = False
    notes: Optional[str] = None
    auto_confirm: bool = False
    override_balance_cap: bool = False
    override_reason: Optional[str] = Field(default=None, max_length=300)


class PaymentDecisionRequest(BaseModel):
    decision: str  # confirmed | rejected


class PlatformPaymentCreateRequest(BaseModel):
    amount_usd: Optional[float] = Field(default=None, gt=0)
    currency: str = "USD"
    fx_regime: Optional[str] = None
    amount_original: Optional[float] = Field(default=None, gt=0)
    payment_method: str
    payment_method_other: Optional[str] = None
    wallet_provider: Optional[str] = Field(default=None, max_length=80)
    sender_name: Optional[str] = Field(default=None, max_length=160)
    sender_phone_or_wallet_id: Optional[str] = Field(default=None, max_length=120)
    transfer_ref: Optional[str] = Field(default=None, max_length=150)
    exchange_office: Optional[str] = Field(default=None, max_length=150)
    payment_ref: Optional[str] = None
    receipt_url: Optional[str] = None
    receipt_attachment_ref: Optional[str] = Field(default=None, max_length=500)
    receipt_mime: Optional[str] = Field(default=None, max_length=80)
    receipt_size_bytes: Optional[int] = Field(default=None, ge=0)
    billing_cycle: Optional[str] = None
    confirm_duplicate_ref: bool = False
    notes: Optional[str] = None


# ---------------------------------------------------------------------------
# Public, Health & Platform Root Endpoints
# ---------------------------------------------------------------------------

@app.on_event("startup")
def _run_master_migrations_on_startup():
    if os.getenv("POSTGRES_PASSWORD"):
        try:
            db = tenant_manager.get_master_db()
            try:
                platform_svc.ensure_master_schema_upgrades(db)
                tenants = db.fetch_all("SELECT id, db_name FROM tenants WHERE is_active = TRUE")
                for t in tenants:
                    try:
                        tdb = tenant_manager.get_tenant_db(str(t["db_name"]))
                        try:
                            wts.ensure_auth_and_invite_schema_upgrades(tdb)
                            dc_svc.ensure_tenant_schema_upgrades(tdb)
                            wb_svc.ensure_workbooks_schema(tdb)
                            wb_svc.repair_orphaned_workbook_entities(tdb, str(t["id"]))
                            doc_svc.ensure_document_vault_schema(tdb)
                            acct_svc.ensure_accounting_schema(tdb)
                        finally:
                            if tenant_manager._custom_tenant_factory is None:
                                tdb.close()
                    except Exception as exc:
                        print(f"[startup-migration] tenant {t.get('db_name')} upgrade error: {exc}", flush=True)
            finally:
                if tenant_manager._custom_master_factory is None:
                    db.close()
        except Exception as exc:
            print(f"[startup-migration] master upgrade error: {exc}", flush=True)


@app.get("/health")
def health():
    return {"status": "ok", "version": "3.4.0", "mode": "multi-tenant-isolated-db"}


@app.get("/ready")
def readiness(master_db: DBAdapter = Depends(get_master_db)):
    status = platform_svc.get_platform_readiness(master_db)
    if not status["ready"]:
        return JSONResponse(status_code=503, content=status)
    return status


@app.get("/api/public/tenant-info")
def public_tenant_info(request: Request):
    """Returns active subdomain white-label branding only (never leaks other tenants)."""
    return svc.get_public_tenant_info(request.state.tenant, request.state.tenant_db)


@app.get("/api/public/plans")
def public_plans(master_db: DBAdapter = Depends(get_master_db)):
    return [p for p in platform_svc.list_billing_plans(master_db) if p["is_active"]]


# ---------------------------------------------------------------------------
# Host-Bound Auth Endpoints (/api/auth/* — Exempt from HTTP 402 Gate)
# ---------------------------------------------------------------------------

def _extract_client_ip(request: Request) -> str:
    xff = request.headers.get("x-forwarded-for", "").strip()
    if xff:
        return xff.split(",")[0].strip()
    xri = request.headers.get("x-real-ip", "").strip()
    if xri:
        return xri
    return request.client.host if request.client else "unknown"


@app.post("/api/auth/login")
def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    client_ip = _extract_client_ip(request)
    clean_email = (payload.email or "").strip().lower()
    platform_svc.check_login_rate_limit("tenant", client_ip, clean_email)
    onboarding_svc.assert_vendor_can_signin(master_db, str(tenant.get("slug") or ""))
    try:
        result = svc.authenticate_tenant_user(
            tenant_db=tenant_db,
            tenant=tenant,
            incoming_host=request.state.host,
            email=payload.email,
            password=payload.password,
            mfa_code=payload.mfa_code,
            selected_portal=payload.selected_portal,
            ip_address=client_ip,
        )
    except ServiceError as exc:
        if exc.status_code == 401:
            platform_svc.record_login_failure("tenant", client_ip, clean_email)
            detail = exc.detail if "MFA" in exc.detail else "Invalid email or password."
            raise HTTPException(status_code=401, detail=detail)
        raise
    platform_svc.clear_login_failures("tenant", client_ip, clean_email)
    response.set_cookie(
        key=COOKIE_NAME,
        value=result["access_token"],
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
        max_age=28800,
    )
    return result


@app.post("/api/auth/logout")
def logout(request: Request, response: Response):
    try:
        tenant = getattr(request.state, "tenant", None)
        tenant_db = getattr(request.state, "tenant_db", None)
        if tenant and tenant_db:
            actor = authenticate_request_context(
                method="GET",
                headers=request.headers,
                cookies=request.cookies,
                incoming_host=request.state.host,
                tenant=tenant,
                tenant_db=tenant_db,
            )
            wts.log_access_audit(
                tenant_db,
                tenant_id=str(tenant["id"]),
                actor=actor,
                action="auth.logout",
                resource_type="user",
                resource_id=str(actor.get("sub") or ""),
                target_role=normalize_role(str(actor.get("canonical_role") or actor.get("role") or "")),
                outcome="allowed",
                reason="Signed out cleanly.",
                ip_address=_extract_client_ip(request),
            )
    except Exception:
        pass
    response.delete_cookie(COOKIE_NAME, path="/", samesite="lax", secure=True, httponly=True)
    return {"logged_out": True}


@app.get("/api/auth/me")
def me(actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES))):
    return {"user": actor}


class PartnerSelfRegisterPayload(BaseModel):
    portal_role: str = Field(..., min_length=3, max_length=40)
    full_name: str = Field(..., min_length=2, max_length=150)
    email: str = Field(..., min_length=5, max_length=255)
    phone: Optional[str] = Field(default=None, max_length=64)
    password: str = Field(..., min_length=1, max_length=200)
    enable_mfa: bool = False
    mfa_secret: Optional[str] = Field(default=None, max_length=128)
    mfa_code: Optional[str] = Field(default=None, max_length=16)
    # Portal-specific entity fields
    organization_name: Optional[str] = Field(default=None, max_length=255)
    company_name: Optional[str] = Field(default=None, max_length=255)
    source_name: Optional[str] = Field(default=None, max_length=255)
    facility_name: Optional[str] = Field(default=None, max_length=255)
    governorate: Optional[str] = Field(default=None, max_length=128)
    hub_fo: Optional[str] = Field(default=None, max_length=128)
    district: Optional[str] = Field(default=None, max_length=128)
    location: Optional[str] = Field(default=None, max_length=128)
    truck_count: Optional[int] = Field(default=None, ge=0, le=5000)
    daily_capacity_m3: Optional[float] = Field(default=None, ge=0)


class RegisterMfaPreviewPayload(BaseModel):
    email: Optional[str] = Field(default=None, max_length=255)


class AuthOwnProfilePatchPayload(BaseModel):
    full_name: Optional[str] = Field(default=None, min_length=1, max_length=150)
    phone: Optional[str] = Field(default=None, max_length=64)
    org_name: Optional[str] = Field(default=None, max_length=255)
    party: Optional[dict[str, Any]] = None


class PartnerRegistrationReviewPayload(BaseModel):
    action: str = Field(..., min_length=3, max_length=32)  # approve | suspend | reject
    reason: Optional[str] = Field(default=None, max_length=400)
    client_id: Optional[str] = None
    contract_id: Optional[str] = None
    lta_rate_id: Optional[int] = None
    contract_ref: Optional[str] = Field(default=None, max_length=64)
    contract_name: Optional[str] = Field(default=None, max_length=255)
    authority_approval_no: Optional[str] = Field(default=None, max_length=120)


@app.post("/api/auth/register/mfa-preview")
def auth_register_mfa_preview(
    payload: RegisterMfaPreviewPayload,
    request: Request,
):
    require_tenant_context(request)
    return wts.preview_registration_mfa(
        email=payload.email or f"partner@{request.state.host}",
        host=request.state.host,
    )


@app.post("/api/auth/register", status_code=201)
def auth_partner_self_register(
    payload: PartnerSelfRegisterPayload,
    request: Request,
    response: Response,
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    onboarding_svc.assert_vendor_can_signin(master_db, str(tenant.get("slug") or ""))
    result = wts.register_partner_self_service(
        tenant_db,
        tenant_id=str(tenant["id"]),
        tenant_slug=str(tenant["slug"]),
        incoming_host=request.state.host,
        payload=payload.model_dump(),
        ip_address=_extract_client_ip(request),
    )
    response.set_cookie(
        key=COOKIE_NAME,
        value=result["access_token"],
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
        max_age=28800,
    )
    return result


@app.get("/api/auth/profile")
def auth_get_own_profile(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.get_own_auth_profile(tenant_db, tenant_id=str(tenant["id"]), actor=actor)


@app.patch("/api/auth/profile")
def auth_patch_own_profile(
    payload: AuthOwnProfilePatchPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.update_own_auth_profile(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(exclude_unset=True),
    )


@app.post("/api/auth/revoke-other-sessions")
def auth_revoke_own_other_sessions(
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    res = wts.revoke_own_other_sessions(tenant_db, tenant_id=str(tenant["id"]), actor=actor)
    new_token = _reissue_session_cookie_after_rotation(
        response=response,
        actor=actor,
        tenant=tenant,
        host=request.state.host,
        session_version=int(res["session_version"]),
    )
    return {**res, "access_token": new_token, "token_type": "bearer"}


@app.get("/api/auth/my-audit-logs")
def auth_my_audit_logs(
    request: Request,
    limit: int = Query(50, ge=1, le=200),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "logs": wts.list_own_audit_logs(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            limit=limit,
        )
    }


@app.get("/api/portal/my-scope")
def portal_my_scope(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.get_my_portal_scope(tenant_db, tenant_id=str(tenant["id"]), actor=actor)


@app.get("/api/admin/partner-registrations")
def admin_list_partner_registrations(
    request: Request,
    include_all: bool = Query(False),
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "items": wts.list_partner_registrations(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            include_all=include_all,
        )
    }


@app.post("/api/admin/partner-registrations/{party_type}/{party_id}/review")
def admin_review_partner_registration(
    party_type: str,
    party_id: str,
    payload: PartnerRegistrationReviewPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.review_partner_registration(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        party_type=party_type,
        party_id=party_id,
        action=payload.action,
        payload=payload.model_dump(exclude_unset=True),
    )


class AuthChangePasswordPayload(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=200)
    new_password: str = Field(..., min_length=1, max_length=200)
    sign_out_other_devices: bool = True


class AuthForgotPasswordPayload(BaseModel):
    email: str = Field(..., min_length=3, max_length=255)


class AuthResetPasswordPayload(BaseModel):
    token: str = Field(..., min_length=8, max_length=256)
    new_password: str = Field(..., min_length=1, max_length=200)


class AuthMfaVerifyPayload(BaseModel):
    secret: str = Field(..., min_length=8, max_length=128)
    code: str = Field(..., min_length=6, max_length=16)


class AuthMfaDisablePayload(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=200)


def _reissue_session_cookie_after_rotation(
    *,
    response: Response,
    actor: dict[str, Any],
    tenant: dict[str, Any],
    host: str,
    session_version: int,
) -> str:
    from auth import create_host_bound_token

    new_token = create_host_bound_token(
        user_id=str(actor.get("sub") or actor.get("id") or ""),
        email=str(actor.get("email") or ""),
        full_name=str(actor.get("full_name") or ""),
        role=str(actor.get("role") or actor.get("canonical_role") or ""),
        tenant_id=str(tenant["id"]),
        tenant_slug=str(tenant["slug"]),
        host=host,
        vendor_id=actor.get("vendor_id"),
        client_id=actor.get("client_id"),
        subcontractor_id=actor.get("subcontractor_id"),
        source_id=actor.get("source_id"),
        beneficiary_id=actor.get("beneficiary_id"),
        session_version=int(session_version),
    )
    response.set_cookie(
        key=COOKIE_NAME,
        value=new_token,
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
        max_age=28800,
    )
    return new_token


@app.post("/api/auth/change-password")
def auth_change_password(
    payload: AuthChangePasswordPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    res = media_svc.change_own_password(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        current_password=payload.current_password,
        new_password=payload.new_password,
        sign_out_other_devices=payload.sign_out_other_devices,
    )
    new_token = _reissue_session_cookie_after_rotation(
        response=response,
        actor=actor,
        tenant=tenant,
        host=request.state.host,
        session_version=int(res["session_version"]),
    )
    return {**res, "access_token": new_token, "token_type": "bearer"}


@app.post("/api/auth/forgot-password")
def auth_forgot_password(
    payload: AuthForgotPasswordPayload,
    request: Request,
):
    tenant, tenant_db = require_tenant_context(request)
    client_ip = _extract_client_ip(request)
    clean_email = payload.email.strip().lower()
    known_user_id: Optional[str] = None
    try:
        user_row = tenant_db.fetch_one(
            "SELECT id FROM users WHERE lower(email) = :email AND is_active = TRUE",
            {"email": clean_email},
        )
        if user_row and user_row.get("id"):
            known_user_id = str(user_row["id"])
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        known_user_id = None

    res = media_svc.request_password_reset(
        tenant_db,
        tenant_id=str(tenant["id"]),
        host=request.state.host,
        email=clean_email,
        known_user_id=known_user_id,
        rate_limit_key=f"{client_ip}:{clean_email}",
    )
    return {"ok": True, "message": res["message"]}


@app.post("/api/auth/reset-password")
def auth_reset_password(
    payload: AuthResetPasswordPayload,
    request: Request,
):
    tenant, tenant_db = require_tenant_context(request)
    return media_svc.confirm_password_reset(
        tenant_db,
        tenant_id=str(tenant["id"]),
        host=request.state.host,
        raw_token=payload.token,
        new_password=payload.new_password,
    )


@app.post("/api/auth/mfa/setup")
def auth_mfa_setup(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.setup_user_totp_mfa(
        tenant_db,
        tenant_id=str(tenant["id"]),
        host=request.state.host,
        actor=actor,
    )


@app.post("/api/auth/mfa/verify")
def auth_mfa_verify(
    payload: AuthMfaVerifyPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.verify_user_totp_mfa(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        secret=payload.secret,
        code=payload.code,
    )


@app.post("/api/auth/mfa/disable")
def auth_mfa_disable(
    payload: AuthMfaDisablePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.disable_user_totp_mfa(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        current_password=payload.current_password,
    )


@app.get("/api/tenant/announcements")
def tenant_announcements(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, _ = require_tenant_context(request)
    return {"announcements": platform_svc.list_tenant_active_announcements(master_db, tenant)}


# ---------------------------------------------------------------------------
# Billing Endpoints (/api/billing/* — Exempt from HTTP 402 Gate)
# ---------------------------------------------------------------------------

@app.get("/api/billing/payment-methods")
def billing_payment_methods(
    _actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    return svc.PAYMENT_METHODS


@app.get("/api/billing/status")
def billing_status(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, _ = require_tenant_context(request)
    return svc.get_tenant_billing_status(master_db, tenant)


@app.post("/api/billing/payments")
def billing_submit_payment(
    payload: PlatformPaymentCreateRequest,
    request: Request,
    response: Response,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/billing/payments",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: svc.submit_platform_payment(master_db, tenant, body, tenant_db=tenant_db),
    )


# ---------------------------------------------------------------------------
# Tenant Admin Portal Endpoints (/api/admin/* — Role: tenant_admin / wac_admin ONLY)
# ---------------------------------------------------------------------------

@app.put("/api/admin/branding")
def admin_update_branding(
    payload: BrandingUpdateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    return svc.update_tenant_branding(
        master_db=master_db,
        tenant_db=tenant_db,
        tenant=tenant,
        payload=payload.model_dump(),
        invalidate_cache=tenant_manager.invalidate_tenant,
    )


@app.get("/api/admin/clients")
def admin_list_clients(
    request: Request,
    status: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_clients(tenant_db, status=status)


@app.post("/api/admin/clients", status_code=201)
def admin_create_client(
    payload: ClientCreateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    body["currency"] = svc.validate_currency_code(body.get("currency"))
    return svc.create_client(tenant_db, tenant_id=tenant["id"], payload=body)


@app.get("/api/admin/contracts")
def admin_list_contracts(
    request: Request,
    client_id: Optional[str] = Query(None),
    status: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_contracts(tenant_db, client_id=client_id, status=status)


@app.post("/api/admin/contracts", status_code=201)
def admin_create_contract(
    payload: ContractCreateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    body["currency"] = svc.validate_currency_code(body.get("currency"))
    return svc.create_contract(tenant_db, tenant_id=tenant["id"], payload=body)


@app.get("/api/admin/subcontractors")
def admin_list_subcontractors(
    request: Request,
    status: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractors(tenant_db, status=status)


@app.post("/api/admin/subcontractors", status_code=201)
def admin_create_subcontractor(
    payload: SubcontractorCreateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    svc.enforce_tenant_quota(master_db, tenant, tenant_db, "subcontractors")
    return svc.create_subcontractor(tenant_db, tenant_id=tenant["id"], payload=payload.model_dump())


@app.get("/api/admin/lta-rates")
def admin_lta_rates(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    include_deleted: bool = Query(False),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_lta_rates(
        tenant_db,
        client_id=client_id,
        contract_id=contract_id,
        include_deleted=include_deleted,
    )


@app.post("/api/admin/lta-rates", status_code=201)
def admin_create_lta_rate(
    payload: dict[str, Any],
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.create_lta_rate(tenant_db, actor=actor, payload=payload)


@app.put("/api/admin/lta-rates/{rate_id}")
@app.patch("/api/admin/lta-rates/{rate_id}")
def admin_update_lta_rate(
    rate_id: int,
    payload: dict[str, Any],
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.update_lta_rate(tenant_db, actor=actor, rate_id=rate_id, payload=payload)


@app.delete("/api/admin/lta-rates/{rate_id}")
def admin_delete_lta_rate(
    rate_id: int,
    request: Request,
    reason: str = Query(default=""),
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.delete_lta_rate(tenant_db, actor=actor, rate_id=rate_id, reason=reason)


@app.get("/api/admin/facilities")
def admin_list_facilities(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    include_deleted: bool = Query(False),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_facilities(
        tenant_db,
        include_lta_rates=True,
        client_id=client_id,
        contract_id=contract_id,
        include_deleted=include_deleted,
    )


@app.post("/api/admin/facilities", status_code=201)
def admin_create_facility(
    payload: FacilityCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    svc.enforce_tenant_quota(master_db, tenant, tenant_db, "facilities")
    return svc.create_facility(
        tenant_db, payload.model_dump(exclude_none=True), actor_role=str(actor.get("role", "vendor_admin"))
    )


@app.put("/api/admin/facilities/{facility_id}")
def admin_update_facility(
    facility_id: int,
    payload: FacilityUpdateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.update_facility(
        tenant_db, facility_id, payload.model_dump(exclude_none=True), actor_role=str(actor.get("role", "vendor_admin"))
    )


@app.delete("/api/admin/facilities/{facility_id}")
def admin_delete_facility(
    facility_id: int,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.delete_facility(tenant_db, facility_id)


@app.get("/api/admin/subcontractor-rates")
def admin_list_subcontractor_rates(
    request: Request,
    subcontractor_id: Optional[str] = Query(None),
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    include_deleted: bool = Query(False),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractor_rates(
        tenant_db,
        subcontractor_id=subcontractor_id,
        client_id=client_id,
        contract_id=contract_id,
        include_deleted=include_deleted,
    )


@app.put("/api/admin/subcontractor-rates")
def admin_upsert_subcontractor_rate(
    payload: SubcontractorRateUpsertRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.upsert_subcontractor_rate(tenant_db, payload.model_dump())


@app.get("/api/admin/dashboard")
def admin_executive_dashboard(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    subcontractor_id: Optional[str] = Query(None),
    year: Optional[int] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.get_canonical_executive_kpis(
        tenant_db,
        client_id=client_id,
        contract_id=contract_id,
        subcontractor_id=subcontractor_id,
        year=year,
    )


@app.get("/api/admin/gross-margin")
@app.get("/api/admin/margins")
def admin_margins(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    subcontractor_id: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.get_gross_margin_analytics(
        tenant_db,
        client_id=client_id,
        contract_id=contract_id,
        subcontractor_id=subcontractor_id,
    )


@app.get("/api/admin/margin-reconciliation")
def admin_margin_reconciliation(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    subcontractor_id: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.get_gross_margin_analytics(
        tenant_db,
        client_id=client_id,
        contract_id=contract_id,
        subcontractor_id=subcontractor_id,
    )


@app.get("/api/admin/deliveries")
def admin_list_deliveries(
    request: Request,
    facility_id: Optional[int] = Query(None),
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    subcontractor_id: Optional[str] = Query(None),
    vendor_code: Optional[str] = Query(None),
    pod_signed: Optional[bool] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    status: Optional[str] = Query(None),
    include_deleted: bool = Query(False),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_deliveries(
        tenant_db,
        facility_id=facility_id,
        client_id=client_id,
        contract_id=contract_id,
        subcontractor_id=subcontractor_id,
        vendor_code=vendor_code,
        pod_signed=pod_signed,
        start_date=start_date.isoformat() if start_date else None,
        end_date=end_date.isoformat() if end_date else None,
        status=status,
        include_deleted=include_deleted,
    )


@app.post("/api/admin/deliveries", status_code=201)
def admin_create_delivery(
    payload: DeliveryCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.create_delivery(tenant_db, actor=actor, payload=payload.model_dump())


@app.patch("/api/admin/deliveries/{delivery_id}/verify")
def admin_verify_delivery(
    delivery_id: int,
    payload: DeliveryVerifyRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.verify_delivery(
        tenant_db, actor=actor, delivery_id=delivery_id, status=payload.status, remarks=payload.remarks
    )


@app.get("/api/admin/client-invoices")
def admin_list_client_invoices(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_client_invoices(tenant_db, client_id=client_id, contract_id=contract_id)


@app.post("/api/admin/client-invoices", status_code=201)
def admin_generate_client_invoice(
    payload: ClientInvoiceGenerateRequest,
    request: Request,
    response: Response,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/admin/client-invoices",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: svc.generate_client_invoice(tenant_db, body, master_db=master_db),
    )


@app.patch("/api/admin/client-invoices/{invoice_id}/issue")
def admin_issue_client_invoice(
    invoice_id: str,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.update_client_invoice_status(tenant_db, invoice_id, "issued")


@app.patch("/api/admin/client-invoices/{invoice_id}/void")
def admin_void_client_invoice(
    invoice_id: str,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.update_client_invoice_status(tenant_db, invoice_id, "void")


@app.get("/api/admin/subcontractor-invoices")
def admin_list_subcontractor_invoices(
    request: Request,
    subcontractor_id: Optional[str] = Query(None),
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractor_invoices(
        tenant_db,
        subcontractor_id=subcontractor_id,
        client_id=client_id,
        contract_id=contract_id,
    )


@app.patch("/api/admin/subcontractor-invoices/{invoice_id}/review")
def admin_review_subcontractor_invoice(
    invoice_id: str,
    payload: SubcontractorInvoiceReviewRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.review_subcontractor_invoice(
        tenant_db, invoice_id=invoice_id, decision=payload.decision, notes=payload.notes
    )


@app.get("/api/admin/payments")
def admin_list_payments(
    request: Request,
    invoice_type: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_invoice_payments(tenant_db, invoice_type=invoice_type)


@app.post("/api/admin/payments", status_code=201)
def admin_record_payment(
    payload: InvoicePaymentCreateRequest,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/admin/payments",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: svc.record_invoice_payment(tenant_db, actor=actor, payload=body, master_db=master_db),
    )


@app.patch("/api/admin/payments/{payment_id}/decision")
def admin_confirm_payment(
    payment_id: str,
    payload: PaymentDecisionRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.confirm_invoice_payment(tenant_db, payment_id=payment_id, decision=payload.decision)


# ---------------------------------------------------------------------------
# Client Portal Endpoints (/api/client/* — Role: client / client_who ONLY)
# Strictly HTTP 403 on subcontractor rates, subcontractor invoices, and margins.
# ---------------------------------------------------------------------------

def _enforce_client_scope(actor: Mapping[str, Any], requested_client_id: Optional[str]) -> Optional[str]:
    """Bind /api/client/* endpoints to actor['client_id'] to block horizontal escalation."""
    bound = str(actor.get("client_id") or "").strip() or None
    req = str(requested_client_id or "").strip() or None
    if bound and req and req != bound:
        raise HTTPException(status_code=403, detail="Cross-client access is forbidden.")
    return bound or req


@app.get("/api/client/lta-rates")
def client_lta_rates(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    scoped_client_id = _enforce_client_scope(actor, client_id)
    return svc.list_lta_rates(tenant_db, client_id=scoped_client_id, contract_id=contract_id)


@app.get("/api/client/facilities")
def client_facilities(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    include_deleted: bool = Query(False),
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    scoped_client_id = _enforce_client_scope(actor, client_id)
    return svc.list_facilities(
        tenant_db,
        include_lta_rates=True,
        client_id=scoped_client_id,
        contract_id=contract_id,
        include_deleted=include_deleted,
    )


@app.post("/api/client/facilities", status_code=201)
def client_create_facility(
    payload: FacilityCreateRequest,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    svc.enforce_tenant_quota(master_db, tenant, tenant_db, "facilities")
    body = payload.model_dump(exclude_none=True)
    scoped_client_id = _enforce_client_scope(actor, body.get("client_id"))
    if scoped_client_id:
        body["client_id"] = scoped_client_id
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/client/facilities",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: svc.create_facility(tenant_db, body, actor_role="client_portal"),
    )


@app.put("/api/client/facilities/{facility_id}")
def client_update_facility(
    facility_id: int,
    payload: FacilityUpdateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    scoped_client_id = _enforce_client_scope(actor, None)
    if scoped_client_id:
        fac = tenant_db.fetch_one("SELECT client_id FROM health_facilities WHERE id = :id", {"id": facility_id})
        if fac and fac.get("client_id") and str(fac["client_id"]) != scoped_client_id:
            raise HTTPException(status_code=403, detail="Cross-client facility modification is forbidden.")
    return svc.update_facility(
        tenant_db, facility_id, payload.model_dump(exclude_none=True), actor_role="client_portal"
    )


@app.get("/api/client/deliveries")
def client_deliveries(
    request: Request,
    facility_id: Optional[int] = Query(None),
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    scoped_client_id = _enforce_client_scope(actor, client_id)
    return svc.list_deliveries(
        tenant_db,
        facility_id=facility_id,
        client_id=scoped_client_id,
        contract_id=contract_id,
        start_date=start_date.isoformat() if start_date else None,
        end_date=end_date.isoformat() if end_date else None,
    )


@app.patch("/api/client/deliveries/{delivery_id}/verify")
def client_verify_delivery(
    delivery_id: int,
    payload: DeliveryVerifyRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    scoped_client_id = _enforce_client_scope(actor, None)
    if scoped_client_id:
        deliv = tenant_db.fetch_one(
            """
            SELECT COALESCE(d.client_id, hf.client_id) AS client_id
            FROM daily_deliveries d
            JOIN health_facilities hf ON hf.id = d.facility_id
            WHERE d.id = :id
            """,
            {"id": delivery_id},
        )
        if deliv and deliv.get("client_id") and str(deliv["client_id"]) != scoped_client_id:
            raise HTTPException(status_code=403, detail="Cross-client delivery verification is forbidden.")
    return svc.verify_delivery(
        tenant_db, actor=actor, delivery_id=delivery_id, status=payload.status, remarks=payload.remarks
    )


@app.get("/api/client/invoices")
def client_invoices(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    scoped_client_id = _enforce_client_scope(actor, client_id)
    return svc.list_client_invoices(tenant_db, client_id=scoped_client_id, contract_id=contract_id)


@app.post("/api/client/payments", status_code=201)
def client_submit_payment(
    payload: InvoicePaymentCreateRequest,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    data = payload.model_dump()
    data["auto_confirm"] = False
    if str(data.get("invoice_type") or "").strip().lower() != "client":
        raise HTTPException(status_code=403, detail="Client users can only submit receipts for client invoices.")
    scoped_client_id = _enforce_client_scope(actor, None)
    if scoped_client_id:
        inv = tenant_db.fetch_one(
            "SELECT client_id FROM client_invoices WHERE id = :id",
            {"id": str(data.get("invoice_id") or "")},
        )
        if inv and inv.get("client_id") and str(inv["client_id"]) != scoped_client_id:
            raise HTTPException(status_code=403, detail="Cross-client payment submission is forbidden.")
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/client/payments",
        payload=data,
        status_code=201,
        master_db=master_db,
        handler=lambda: svc.record_invoice_payment(tenant_db, actor=actor, payload=data, master_db=master_db),
    )


@app.get("/api/client/payments")
def client_list_payments(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    scoped_client_id = _enforce_client_scope(actor, None)
    return svc.list_invoice_payments(tenant_db, invoice_type="client", client_id=scoped_client_id)


# ---------------------------------------------------------------------------
# Subcontractor Portal Endpoints (/api/subcontractor/* — Role: subcontractor ONLY)
# Strictly HTTP 403 on LTA rates, client invoices, and margins.
# ---------------------------------------------------------------------------

@app.get("/api/subcontractor/facilities")
def subcontractor_facilities(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    include_deleted: bool = Query(False),
    actor: dict[str, Any] = Depends(require_roles(*SUBCONTRACTOR_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    sub_scope = str(actor.get("subcontractor_id") or actor["sub"])
    return svc.list_facilities(
        tenant_db,
        include_lta_rates=False,
        subcontractor_id=sub_scope,
        client_id=client_id,
        contract_id=contract_id,
        include_deleted=include_deleted,
    )


@app.get("/api/subcontractor/rates")
def subcontractor_own_rates(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*SUBCONTRACTOR_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    sub_scope = str(actor.get("subcontractor_id") or actor["sub"])
    return svc.list_subcontractor_rates(
        tenant_db, subcontractor_id=sub_scope, client_id=client_id, contract_id=contract_id
    )


@app.get("/api/subcontractor/deliveries")
def subcontractor_deliveries(
    request: Request,
    facility_id: Optional[int] = Query(None),
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    pod_signed: Optional[bool] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*SUBCONTRACTOR_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    sub_scope = str(actor.get("subcontractor_id") or actor["sub"])
    return svc.list_deliveries(
        tenant_db,
        facility_id=facility_id,
        client_id=client_id,
        contract_id=contract_id,
        pod_signed=pod_signed,
        start_date=start_date.isoformat() if start_date else None,
        end_date=end_date.isoformat() if end_date else None,
        subcontractor_id=sub_scope,
    )


@app.post("/api/subcontractor/deliveries", status_code=201)
def subcontractor_create_delivery(
    payload: DeliveryCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*SUBCONTRACTOR_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.create_delivery(tenant_db, actor=actor, payload=payload.model_dump())


@app.get("/api/subcontractor/invoices")
def subcontractor_list_invoices(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*SUBCONTRACTOR_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    sub_scope = str(actor.get("subcontractor_id") or actor["sub"])
    return svc.list_subcontractor_invoices(
        tenant_db, subcontractor_id=sub_scope, client_id=client_id, contract_id=contract_id
    )


@app.post("/api/subcontractor/invoices", status_code=201)
def subcontractor_submit_invoice(
    payload: SubcontractorInvoiceSubmitRequest,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*SUBCONTRACTOR_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    sub_scope = str(actor.get("subcontractor_id") or actor["sub"])
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/subcontractor/invoices",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: svc.submit_subcontractor_invoice(
            tenant_db, subcontractor_id=sub_scope, payload=body, master_db=master_db
        ),
    )


@app.get("/api/subcontractor/payouts")
def subcontractor_payouts(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*SUBCONTRACTOR_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    sub_scope = str(actor.get("subcontractor_id") or actor["sub"])
    return svc.list_invoice_payments(tenant_db, subcontractor_id=sub_scope)


# ---------------------------------------------------------------------------
# Role-Isolated Excel Round-Trip Endpoints (Client- & Vendor-Agnostic)
# ---------------------------------------------------------------------------

XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@app.get("/api/admin/excel/export")
def admin_excel_export(
    request: Request,
    template: str = Query("client_budget", pattern="^(client_budget|who_client|subcontractor)$"),
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    client_code: Optional[str] = Query(None),
    subcontractor_id: Optional[str] = Query(None),
    vendor_code: Optional[str] = Query(None),
    year: int = Query(2026, ge=2024, le=2035),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    if template == "subcontractor":
        filename, payload = excel_svc.export_subcontractor_workbook(
            tenant_db,
            tenant,
            subcontractor_id=subcontractor_id,
            vendor_code=vendor_code,
            client_id=client_id,
            contract_id=contract_id,
            year=year,
        )
    else:
        filename, payload = excel_svc.export_client_budget_workbook(
            tenant_db,
            tenant,
            include_margins=True,
            client_id=client_id,
            contract_id=contract_id,
            client_code=client_code,
            year=year,
        )
    return Response(
        content=payload,
        media_type=XLSX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/admin/excel/import")
async def admin_excel_import(
    request: Request,
    file: UploadFile = File(...),
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    subcontractor_id: Optional[str] = Query(None),
    vendor_code: Optional[str] = Query(None),
    quarantine_invalid_rows: bool = Query(False),
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    return excel_svc.import_deliveries_workbook(
        tenant_db,
        actor=actor,
        content=content,
        filename=file.filename or "upload.xlsx",
        client_id=client_id,
        contract_id=contract_id,
        subcontractor_id=subcontractor_id,
        vendor_code=vendor_code,
        quarantine_invalid_rows=quarantine_invalid_rows,
    )


@app.get("/api/client/excel/export")
def client_excel_export(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    client_code: Optional[str] = Query(None),
    year: int = Query(2026, ge=2024, le=2035),
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    """Client export strictly excludes subcontractor costs and gross margins."""
    tenant, tenant_db = require_tenant_context(request)
    scoped_client_id = _enforce_client_scope(actor, client_id)
    filename, payload = excel_svc.export_client_budget_workbook(
        tenant_db,
        tenant,
        include_margins=False,
        client_id=scoped_client_id,
        contract_id=contract_id,
        client_code=client_code,
        year=year,
    )
    return Response(
        content=payload,
        media_type=XLSX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/subcontractor/excel/export")
def subcontractor_excel_export(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    vendor_code: Optional[str] = Query(None),
    year: int = Query(2026, ge=2024, le=2035),
    actor: dict[str, Any] = Depends(require_roles(*SUBCONTRACTOR_ROLES)),
):
    """Subcontractor export strictly excludes LTA rates, client invoices, and margins."""
    tenant, tenant_db = require_tenant_context(request)
    filename, payload = excel_svc.export_subcontractor_workbook(
        tenant_db,
        tenant,
        subcontractor_id=actor.get("subcontractor_id") or actor["sub"],
        vendor_code=vendor_code,
        client_id=client_id,
        contract_id=contract_id,
        year=year,
    )
    return Response(
        content=payload,
        media_type=XLSX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/subcontractor/excel/import")
async def subcontractor_excel_import(
    request: Request,
    file: UploadFile = File(...),
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    vendor_code: Optional[str] = Query(None),
    quarantine_invalid_rows: bool = Query(False),
    actor: dict[str, Any] = Depends(require_roles(*SUBCONTRACTOR_ROLES)),
):
    """Subcontractor import only allows assigned facilities (HTTP 403 otherwise)."""
    _, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    return excel_svc.import_deliveries_workbook(
        tenant_db,
        actor=actor,
        content=content,
        filename=file.filename or "upload.xlsx",
        client_id=client_id,
        contract_id=contract_id,
        subcontractor_id=actor.get("subcontractor_id") or actor["sub"],
        vendor_code=vendor_code,
        quarantine_invalid_rows=quarantine_invalid_rows,
    )


@app.get("/api/excel/dataset/export")
def excel_dataset_export(
    request: Request,
    dataset: str = Query(..., pattern="^(monthly_plans|water_quality_tests|settlement_ledger)$"),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    """Role-scoped, zero-knowledge .xlsx export logged to access_audit_logs."""
    tenant, tenant_db = require_tenant_context(request)
    filename, payload = excel_svc.export_five_portal_dataset_workbook(
        tenant_db,
        tenant,
        actor=actor,
        dataset=dataset,
    )
    return Response(
        content=payload,
        media_type=XLSX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/excel/dataset/import")
async def excel_dataset_import(
    request: Request,
    file: UploadFile = File(...),
    dataset: str = Query(..., pattern="^(monthly_plans|water_quality_tests)$"),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    """Firewall-safe import with row quarantine and access_audit_logs recording."""
    tenant, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    return excel_svc.import_five_portal_dataset_workbook(
        tenant_db,
        tenant,
        actor=actor,
        dataset=dataset,
        content=content,
        filename=file.filename or "upload.xlsx",
    )


@app.get("/api/excel/adapter/export")
def excel_adapter_export(
    request: Request,
    profile: str = Query(..., pattern="^(client_budget_v9_2|subcontractor_template_v1_2|beneficiary_portal)$"),
    client_id: Optional[str] = Query(None),
    subcontractor_id: Optional[str] = Query(None),
    beneficiary_id: Optional[int] = Query(None),
    year: int = Query(2026, ge=2024, le=2035),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    """Side-by-side opt-in workbook adapter export (v9_2, v1_2, beneficiary_portal) with strict firewalls."""
    tenant, tenant_db = require_tenant_context(request)
    filename, payload = excel_svc.export_adapter_workbook(
        tenant_db,
        tenant,
        actor=actor,
        profile=profile,
        year=year,
        client_id=client_id,
        subcontractor_id=subcontractor_id,
        beneficiary_id=beneficiary_id,
    )
    return Response(
        content=payload,
        media_type=XLSX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/excel/adapter/import")
async def excel_adapter_import(
    request: Request,
    file: UploadFile = File(...),
    profile: str = Query(..., pattern="^(client_budget_v9_2|subcontractor_template_v1_2|beneficiary_portal)$"),
    client_id: Optional[str] = Query(None),
    subcontractor_id: Optional[str] = Query(None),
    beneficiary_id: Optional[int] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    """Side-by-side opt-in workbook adapter import with quarantine validation and access_audit_logs."""
    tenant, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    return excel_svc.import_adapter_workbook(
        tenant_db,
        tenant,
        actor=actor,
        profile=profile,
        content=content,
        filename=file.filename or "upload.xlsx",
        client_id=client_id,
        subcontractor_id=subcontractor_id,
        beneficiary_id=beneficiary_id,
    )


# ---------------------------------------------------------------------------
# Phase 2: 5-Portal Zero-Knowledge Endpoints, Compliance Gates & Audit Logs
# ---------------------------------------------------------------------------

class PortalUserCreatePayload(BaseModel):
    email: str
    full_name: str
    role: str
    org_name: str
    phone: Optional[str] = Field(default=None, max_length=64)
    is_party_admin: bool = False
    password: Optional[str] = Field(default=None, min_length=8)
    generate_temp_password: bool = False
    must_change_password: Optional[bool] = None
    require_mfa: bool = False
    vendor_id: Optional[str] = None
    client_id: Optional[str] = None
    subcontractor_id: Optional[str] = None
    source_id: Optional[str] = None
    beneficiary_id: Optional[int] = None


class PortalUserUpdatePayload(BaseModel):
    full_name: Optional[str] = Field(default=None, max_length=150)
    org_name: Optional[str] = Field(default=None, max_length=255)
    role: Optional[str] = Field(default=None, max_length=48)
    client_id: Optional[str] = None
    subcontractor_id: Optional[str] = None
    source_id: Optional[str] = None
    beneficiary_id: Optional[int] = None
    require_mfa: Optional[bool] = None


class PortalUserStatusPayload(BaseModel):
    status: str = Field(..., max_length=24)
    reason: Optional[str] = Field(default=None, max_length=300)


class PortalUserResetPasswordPayload(BaseModel):
    new_password: Optional[str] = Field(default=None, min_length=12, max_length=128)
    must_change_password: bool = True


class PortalUserMfaActionPayload(BaseModel):
    action: str = Field(..., max_length=24)


class PortalUserRevokeSessionsPayload(BaseModel):
    reason: Optional[str] = Field(default=None, max_length=300)


class WaterSourceCreatePayload(BaseModel):
    name: str
    code: str
    governorate: str
    district: Optional[str] = None
    gps_lat: Optional[float] = None
    gps_lng: Optional[float] = None
    owner_name: Optional[str] = None
    owner_phone: Optional[str] = None
    authority_approval_no: Optional[str] = None
    daily_capacity_m3: float = Field(0, ge=0)
    cost_per_m3_usd: float = Field(0, ge=0)
    is_backup: bool = False
    vendor_id: Optional[str] = None


class WaterSourceUpdatePayload(BaseModel):
    name: Optional[str] = None
    code: Optional[str] = None
    governorate: Optional[str] = None
    district: Optional[str] = None
    gps_lat: Optional[float] = None
    gps_lng: Optional[float] = None
    owner_name: Optional[str] = None
    owner_phone: Optional[str] = None
    authority_approval_no: Optional[str] = None
    daily_capacity_m3: Optional[float] = Field(None, ge=0)
    cost_per_m3_usd: Optional[float] = Field(None, ge=0)
    is_backup: Optional[bool] = None
    approval_status: Optional[str] = None


class BeneficiaryHfCreatePayload(BaseModel):
    client_id: Optional[str] = None
    hf_code: Optional[str] = None
    hf_name: str
    governorate: str = "Aden"
    district: Optional[str] = ""
    hub_destination: Optional[str] = ""
    focal_point_name: Optional[str] = ""
    focal_point_phone: Optional[str] = ""
    focal_point_email: Optional[str] = ""
    target_monthly_liters: int = Field(100000, ge=0)
    duration_months: int = Field(3, ge=1)
    storage_tank_capacity_l: int = Field(20000, ge=0)
    km_asphalt: float = Field(0.0, ge=0)
    km_non_asphalt: float = Field(0.0, ge=0)
    km_pumpy: float = Field(0.0, ge=0)
    status: str = "active"


class BeneficiaryHfUpdatePayload(BaseModel):
    client_id: Optional[str] = None
    hf_code: Optional[str] = None
    hf_name: Optional[str] = None
    governorate: Optional[str] = None
    district: Optional[str] = None
    hub_destination: Optional[str] = None
    focal_point_name: Optional[str] = None
    focal_point_phone: Optional[str] = None
    focal_point_email: Optional[str] = None
    target_monthly_liters: Optional[int] = Field(None, ge=0)
    duration_months: Optional[int] = Field(None, ge=1)
    storage_tank_capacity_l: Optional[int] = Field(None, ge=0)
    status: Optional[str] = None


class WaterQualityTestPayload(BaseModel):
    source_id: str
    client_id: str
    contract_id: Optional[str] = None
    test_type: str = "baseline"
    ph: Optional[float] = None
    turbidity_ntu: Optional[float] = None
    frc_mg_l: Optional[float] = None
    tds: Optional[float] = None
    fecal_coliform_cfu: Optional[float] = None
    lab_name: str
    certificate_ref: str
    expires_at: Optional[str] = None


class WaterQualityReviewPayload(BaseModel):
    decision: str  # approved | rejected


class FleetTankerPayload(BaseModel):
    subcontractor_id: Optional[str] = None
    plate_no: str
    internal_code: Optional[str] = None
    capacity_m3: float = Field(..., gt=0)
    tank_material: Optional[str] = None
    is_backup_fleet: bool = False
    last_sterilization_date: Optional[str] = None
    next_sterilization_due: Optional[str] = None
    quarterly_f01_status: str = "pass"
    quarterly_f01_due: Optional[str] = None
    active: bool = True


class FleetTankerUpdatePayload(BaseModel):
    quarterly_f01_status: Optional[str] = None
    quarterly_f01_due: Optional[str] = None
    last_sterilization_date: Optional[str] = None
    next_sterilization_due: Optional[str] = None
    active: Optional[bool] = None


class MonthlyPlanPayload(BaseModel):
    client_id: Optional[str] = None
    contract_id: str
    beneficiary_id: int
    month_yyyy_mm: str
    target_liters: int = Field(..., gt=0)
    approved_source_id: Optional[str] = None
    assigned_subcontractor_id: Optional[str] = None
    status: str = "approved"


class DispatchTripCreatePayload(BaseModel):
    waybill_no: Optional[str] = None
    client_waybill_ref: Optional[str] = None
    sub_job_ref: Optional[str] = None
    plan_id: Optional[str] = None
    source_id: str
    subcontractor_id: str
    tanker_id: str
    beneficiary_id: int
    client_id: str
    contract_id: Optional[str] = None
    driver_name: str
    driver_phone: Optional[str] = None
    eta_at: Optional[str] = None


class TripF04F05Payload(BaseModel):
    f04_ok: bool
    volume_loaded_l: int = Field(..., gt=0)
    chlorine_method: str
    chlorine_dosage_g: float = Field(..., ge=0)
    contact_time_minutes: int = Field(..., ge=0)
    source_frc_mg_l: Optional[float] = None
    source_turbidity_ntu: Optional[float] = None
    top_hatch_seal_id: str
    discharge_valve_seal_id: str


class TripSubProofPayload(BaseModel):
    arrived_at: Optional[str] = None
    volume_received_l: Optional[int] = Field(None, ge=0)


class TripBeneficiaryVerifyPayload(BaseModel):
    beneficiary_status: str  # confirmed | rejected
    seals_intact: bool
    delivery_frc_mg_l: Optional[float] = None
    delivery_turbidity_ntu: Optional[float] = None
    taste_ok: bool = True
    visual_ok: bool = True
    smell_ok: bool = True
    volume_received_l: Optional[int] = Field(None, ge=0)
    beneficiary_notes: Optional[str] = None


class VerifySubPayoutPayload(BaseModel):
    subcontractor_amount_usd: Optional[float] = Field(None, ge=0)
    notes: Optional[str] = None


class GreenLightPayload(BaseModel):
    client_amount_usd: Optional[float] = Field(None, ge=0)
    waiver_reason: Optional[str] = None
    notes: Optional[str] = None


class SettlementExecutePayload(BaseModel):
    action: str  # mark_client_invoiced | mark_client_paid | mark_sub_paid
    client_amount_usd: Optional[float] = Field(None, ge=0)
    reference_no: Optional[str] = None


class BankAccountPayload(BaseModel):
    owner_type: str  # vendor | subcontractor
    owner_id: Optional[str] = None
    bank_name: str
    account_name: str
    account_number: str
    iban_or_swift: Optional[str] = None
    currency: str = "USD"
    is_primary: bool = True


class CapaUpdatePayload(BaseModel):
    status: Optional[str] = None
    root_cause: Optional[str] = None
    corrective_action: Optional[str] = None


@app.get("/api/chlorination/calculate")
def chlorination_calculate(
    volume_m3: float = Query(20.0, gt=0),
    product: str = Query("65pct_calcium_hypochlorite"),
    target_dose_mg_l: float = Query(1.0, ge=0.2, le=10.0),
    _actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    return wts.calculate_chlorination_dosage(
        volume_m3=volume_m3,
        product=product,
        target_dose_mg_l=target_dose_mg_l,
    )


@app.post("/api/users")
def portal_create_user(
    payload: PortalUserCreatePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    safe_hash_payload = {k: v for k, v in body.items() if k != "password"}

    def _do():
        svc.enforce_tenant_quota(master_db, tenant, tenant_db, "users")
        return wts.create_portal_user(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            payload=body,
        )

    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/users",
        payload=safe_hash_payload,
        status_code=200,
        master_db=master_db,
        handler=_do,
    )


@app.get("/api/users")
def portal_list_users(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {"users": wts.list_portal_users(tenant_db, tenant_id=str(tenant["id"]), actor=actor)}


@app.patch("/api/users/{user_id}")
def portal_update_user_role_scope(
    user_id: str,
    payload: PortalUserUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "user": wts.update_portal_user_role_scope(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            user_id=user_id,
            payload=payload.model_dump(exclude_unset=True),
        )
    }


@app.patch("/api/users/{user_id}/status")
def portal_update_user_status(
    user_id: str,
    payload: PortalUserStatusPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "user": wts.update_portal_user_status(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            user_id=user_id,
            status=payload.status,
            reason=payload.reason,
        )
    }


@app.post("/api/users/{user_id}/reset-password")
def portal_reset_user_password(
    user_id: str,
    request: Request,
    payload: Optional[PortalUserResetPasswordPayload] = None,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.admin_reset_portal_user_password(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        user_id=user_id,
        new_password=payload.new_password if payload else None,
        must_change_password=payload.must_change_password if payload else True,
    )


@app.post("/api/users/{user_id}/mfa")
def portal_update_user_mfa(
    user_id: str,
    payload: PortalUserMfaActionPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "user": wts.admin_update_portal_user_mfa(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            user_id=user_id,
            action=payload.action,
        )
    }


@app.post("/api/users/{user_id}/revoke-sessions")
def portal_revoke_user_sessions(
    user_id: str,
    request: Request,
    payload: Optional[PortalUserRevokeSessionsPayload] = None,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.admin_revoke_portal_user_sessions(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        user_id=user_id,
        reason=payload.reason if payload else None,
    )


@app.get("/api/users/{user_id}/audit-logs")
def portal_user_audit_logs(
    user_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "logs": wts.list_portal_user_audit_logs(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            user_id=user_id,
        )
    }


@app.get("/api/audit-logs")
def portal_audit_logs(
    request: Request,
    outcome: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "logs": wts.list_access_audit_logs(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            outcome=outcome,
        )
    }


@app.get("/api/clients")
def firewall_list_clients(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role == "vendor_admin":
        return {"clients": svc.list_clients(tenant_db)}
    if role == "client_portal":
        cid = str(actor.get("client_id") or "").strip()
        rows = [c for c in svc.list_clients(tenant_db) if str(c["client_id"]) == cid] if cid else []
        return {"clients": rows}
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="clients.list",
        resource_type="clients",
        outcome="denied",
        reason=f"Role '{role}' is blocked from accessing client directory.",
    )
    raise HTTPException(status_code=403, detail="Access denied.")


@app.post("/api/clients", status_code=201)
def firewall_create_client(
    payload: ClientCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    body["currency"] = svc.validate_currency_code(body.get("currency"))
    created = svc.create_client(tenant_db, tenant_id=str(tenant["id"]), payload=body)
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="clients.create",
        resource_type="clients",
        resource_id=str(created.get("client_id") or ""),
        outcome="allowed",
    )
    return created


@app.patch("/api/clients/{client_id}")
def firewall_update_client(
    client_id: str,
    payload: ClientUpdateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    body = {k: v for k, v in payload.model_dump().items() if v is not None}
    if "currency" in body:
        body["currency"] = svc.validate_currency_code(body.get("currency"))
    updated = svc.update_client(tenant_db, tenant_id=str(tenant["id"]), client_id=client_id, payload=body)
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="clients.update",
        resource_type="clients",
        resource_id=client_id,
        outcome="allowed",
    )
    return updated


@app.delete("/api/clients/{client_id}")
def firewall_deactivate_client(
    client_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    deactivated = svc.deactivate_client(tenant_db, tenant_id=str(tenant["id"]), client_id=client_id)
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="clients.deactivate",
        resource_type="clients",
        resource_id=client_id,
        outcome="allowed",
    )
    return deactivated


@app.get("/api/subcontractors")
def firewall_list_subcontractors(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role == "vendor_admin":
        return {"subcontractors": svc.list_subcontractors(tenant_db)}
    if role == "subcontractor_portal":
        sid = str(actor.get("subcontractor_id") or "").strip()
        rows = [s for s in svc.list_subcontractors(tenant_db) if str(s["subcontractor_id"]) == sid] if sid else []
        return {"subcontractors": rows}
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="subcontractors.list",
        resource_type="subcontractors",
        outcome="denied",
        reason=f"Role '{role}' is blocked from accessing subcontractor directory.",
    )
    raise HTTPException(status_code=403, detail="Access denied.")


@app.post("/api/subcontractors", status_code=201)
def firewall_create_subcontractor(
    payload: SubcontractorCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    svc.enforce_tenant_quota(master_db, tenant, tenant_db, "subcontractors")
    created = svc.create_subcontractor(tenant_db, tenant_id=str(tenant["id"]), payload=payload.model_dump())
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="subcontractors.create",
        resource_type="subcontractors",
        resource_id=str(created.get("subcontractor_id") or ""),
        outcome="allowed",
    )
    return created


@app.patch("/api/subcontractors/{subcontractor_id}")
def firewall_update_subcontractor(
    subcontractor_id: str,
    payload: SubcontractorUpdateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    body = {k: v for k, v in payload.model_dump().items() if v is not None}
    updated = svc.update_subcontractor(tenant_db, tenant_id=str(tenant["id"]), subcontractor_id=subcontractor_id, payload=body)
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="subcontractors.update",
        resource_type="subcontractors",
        resource_id=subcontractor_id,
        outcome="allowed",
    )
    return updated


@app.delete("/api/subcontractors/{subcontractor_id}")
def firewall_deactivate_subcontractor(
    subcontractor_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    deactivated = svc.deactivate_subcontractor(tenant_db, tenant_id=str(tenant["id"]), subcontractor_id=subcontractor_id)
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="subcontractors.deactivate",
        resource_type="subcontractors",
        resource_id=subcontractor_id,
        outcome="allowed",
    )
    return deactivated


@app.get("/api/beneficiaries")
def portal_list_beneficiaries_hf(
    request: Request,
    client_id: Optional[str] = Query(default=None),
    include_inactive: bool = Query(default=False),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "beneficiaries": wb_svc.list_beneficiaries_hf(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            client_id=client_id,
            include_inactive=include_inactive,
        )
    }


@app.post("/api/beneficiaries", status_code=201)
def portal_create_beneficiary_hf(
    payload: BeneficiaryHfCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    created = wb_svc.create_beneficiary_hf(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(),
    )
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="beneficiaries.create",
        resource_type="beneficiaries_hf",
        resource_id=str(created.get("id") or ""),
        outcome="allowed",
    )
    return created


@app.patch("/api/beneficiaries/{beneficiary_hf_id}")
def portal_update_beneficiary_hf(
    beneficiary_hf_id: str,
    payload: BeneficiaryHfUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    body = {k: v for k, v in payload.model_dump().items() if v is not None}
    updated = wb_svc.update_beneficiary_hf(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        beneficiary_hf_id=beneficiary_hf_id,
        payload=body,
    )
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="beneficiaries.update",
        resource_type="beneficiaries_hf",
        resource_id=beneficiary_hf_id,
        outcome="allowed",
    )
    return updated


@app.delete("/api/beneficiaries/{beneficiary_hf_id}")
def portal_deactivate_beneficiary_hf(
    beneficiary_hf_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    deactivated = wb_svc.deactivate_beneficiary_hf(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        beneficiary_hf_id=beneficiary_hf_id,
    )
    wts.log_access_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        action="beneficiaries.deactivate",
        resource_type="beneficiaries_hf",
        resource_id=beneficiary_hf_id,
        outcome="allowed",
    )
    return deactivated


@app.post("/api/water-sources")
def portal_create_water_source(
    payload: WaterSourceCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.create_water_source(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(),
    )


@app.get("/api/water-sources")
def portal_list_water_sources(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "water_sources": wts.list_water_sources(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        )
    }


@app.patch("/api/water-sources/{source_id}")
def portal_update_water_source(
    source_id: str,
    payload: WaterSourceUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    body = {k: v for k, v in payload.model_dump().items() if v is not None}
    return wts.update_water_source(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        source_id=source_id,
        payload=body,
    )


@app.delete("/api/water-sources/{source_id}")
def portal_deactivate_water_source(
    source_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.deactivate_water_source(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        source_id=source_id,
    )


@app.post("/api/water-quality-tests")
def portal_submit_quality_test(
    payload: WaterQualityTestPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.submit_water_quality_test(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(),
    )


@app.get("/api/water-quality-tests")
def portal_list_quality_tests(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "tests": wts.list_water_quality_tests(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        )
    }


@app.post("/api/water-quality-tests/{test_id}/review")
def portal_review_quality_test(
    test_id: str,
    payload: WaterQualityReviewPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.review_water_quality_test(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        test_id=test_id,
        decision=payload.decision,
    )


@app.post("/api/fleet-tankers")
def portal_create_fleet_tanker(
    payload: FleetTankerPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.register_fleet_tanker(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(),
    )


@app.get("/api/fleet-tankers")
def portal_list_fleet_tankers(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "tankers": wts.list_fleet_tankers(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        )
    }


@app.patch("/api/fleet-tankers/{tanker_id}")
def portal_update_fleet_tanker(
    tanker_id: str,
    payload: FleetTankerUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.update_fleet_tanker(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        tanker_id=tanker_id,
        payload={k: v for k, v in payload.model_dump().items() if v is not None},
    )


@app.post("/api/monthly-plans")
def portal_create_monthly_plan(
    payload: MonthlyPlanPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.create_monthly_plan(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(),
    )


@app.get("/api/monthly-plans")
def portal_list_monthly_plans(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "plans": wts.list_monthly_plans(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        )
    }


@app.post("/api/dispatch-trips")
def portal_create_dispatch_trip(
    payload: DispatchTripCreatePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/dispatch-trips",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: wts.create_dispatch_trip(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            payload=body,
        ),
    )


@app.get("/api/dispatch-trips")
def portal_list_dispatch_trips(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "trips": wts.list_dispatch_trips(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        )
    }


@app.get("/api/dispatch-trips/{trip_id}")
def portal_get_dispatch_trip(
    trip_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.get_dispatch_trip(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        trip_id=trip_id,
    )


@app.post("/api/dispatch-trips/{trip_id}/f04-f05")
def portal_trip_f04_f05(
    trip_id: str,
    payload: TripF04F05Payload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.submit_trip_f04_f05(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        trip_id=trip_id,
        payload=payload.model_dump(),
    )


@app.post("/api/dispatch-trips/{trip_id}/sub-proof")
def portal_trip_sub_proof(
    trip_id: str,
    payload: TripSubProofPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.submit_subcontractor_delivery_proof(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        trip_id=trip_id,
        payload=payload.model_dump(),
    )


@app.post("/api/dispatch-trips/{trip_id}/verify-sub-payout")
def portal_trip_verify_sub_payout(
    trip_id: str,
    payload: VerifySubPayoutPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.verify_subcontractor_payout(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        trip_id=trip_id,
        payload=payload.model_dump(),
    )


@app.post("/api/dispatch-trips/{trip_id}/beneficiary-verify")
def portal_trip_beneficiary_verify(
    trip_id: str,
    payload: TripBeneficiaryVerifyPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.submit_beneficiary_verification(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        trip_id=trip_id,
        payload=payload.model_dump(),
    )


@app.post("/api/dispatch-trips/{trip_id}/green-light")
def portal_trip_green_light(
    trip_id: str,
    payload: GreenLightPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.grant_client_invoice_green_light(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        trip_id=trip_id,
        payload=payload.model_dump(),
    )


@app.post("/api/dispatch-trips/{trip_id}/settle")
def portal_trip_settle(
    trip_id: str,
    payload: SettlementExecutePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/dispatch-trips/{trip_id}/settle",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: wts.settle_trip_ar_ap(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            trip_id=trip_id,
            payload=body,
        ),
    )


@app.get("/api/capa-incidents")
def portal_list_capa(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "incidents": wts.list_capa_incidents(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        )
    }


@app.post("/api/capa-incidents/{capa_id}/update")
def portal_update_capa(
    capa_id: str,
    payload: CapaUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.update_capa_incident(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        capa_id=capa_id,
        payload={k: v for k, v in payload.model_dump().items() if v is not None},
    )


@app.post("/api/bank-accounts")
def portal_create_bank_account(
    payload: BankAccountPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.create_bank_account(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(),
    )


@app.get("/api/bank-accounts")
def portal_list_bank_accounts(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "bank_accounts": wts.list_bank_accounts(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        )
    }


@app.get("/api/settlement-ledger")
def portal_list_settlement_ledger(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "entries": wts.list_settlement_ledger(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        )
    }


# ---------------------------------------------------------------------------
# Phase 7: Vendor-Issued Hidden / Isolated Portal Invite Links
# ---------------------------------------------------------------------------

class PortalInviteCreatePayload(BaseModel):
    portal_role: str
    label: Optional[str] = Field(default=None, max_length=200)
    invite_email: Optional[str] = Field(default=None, max_length=255)
    email_domain: Optional[str] = Field(default=None, max_length=120)
    require_mfa: bool = False
    party_scope: Optional[dict[str, Any]] = None
    client_id: Optional[str] = None
    subcontractor_id: Optional[str] = None
    source_id: Optional[str] = None
    beneficiary_id: Optional[int] = None
    ttl_hours: int = Field(default=72, ge=1, le=720)
    single_use: bool = True
    max_uses: int = Field(default=1, ge=1, le=50)


class PortalInviteResendPayload(BaseModel):
    ttl_hours: Optional[int] = Field(default=72, ge=1, le=720)


class PortalInviteRedeemPayload(BaseModel):
    portal_role: Optional[str] = None
    token: str


class PortalInviteAcceptPayload(BaseModel):
    portal_role: Optional[str] = None
    token: str
    full_name: str = Field(min_length=2, max_length=150)
    email: str = Field(min_length=5, max_length=255)
    password: str = Field(min_length=12, max_length=128)
    enable_mfa: bool = False
    mfa_secret: Optional[str] = Field(default=None, max_length=128)
    mfa_code: Optional[str] = Field(default=None, max_length=16)


@app.post("/api/invites")
def portal_create_invite(
    payload: PortalInviteCreatePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/invites",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: wts.create_portal_invite_link(
            tenant_db,
            tenant_id=str(tenant["id"]),
            tenant_slug=str(tenant["slug"]),
            actor=actor,
            payload=body,
        ),
    )


@app.get("/api/invites")
def portal_list_invites(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "invites": wts.list_portal_invite_links(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        )
    }


@app.post("/api/invites/{invite_id}/revoke")
def portal_revoke_invite(
    invite_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.revoke_portal_invite_link(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        invite_id=invite_id,
    )


@app.post("/api/invites/{invite_id}/resend")
def portal_resend_invite(
    invite_id: str,
    request: Request,
    payload: Optional[PortalInviteResendPayload] = None,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.resend_portal_invite_link(
        tenant_db,
        tenant_id=str(tenant["id"]),
        tenant_slug=str(tenant["slug"]),
        actor=actor,
        invite_id=invite_id,
        ttl_hours=payload.ttl_hours if payload else None,
    )


@app.post("/api/invites/inspect")
def portal_inspect_invite(
    payload: PortalInviteRedeemPayload,
    request: Request,
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.inspect_portal_invite_link(
        tenant_db,
        tenant_id=str(tenant["id"]),
        incoming_host=request.state.host,
        portal_role=payload.portal_role,
        raw_token=payload.token,
    )


@app.post("/api/invites/accept")
def portal_accept_invite(
    payload: PortalInviteAcceptPayload,
    request: Request,
    response: Response,
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    result = _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/invites/accept",
        payload={
            "portal_role": payload.portal_role,
            "email": payload.email.strip().lower(),
            "token_hash": idem.canonical_payload_hash(payload.token),
        },
        status_code=200,
        master_db=master_db,
        handler=lambda: wts.accept_portal_invite_and_register(
            tenant_db,
            tenant_id=str(tenant["id"]),
            tenant_slug=str(tenant["slug"]),
            incoming_host=request.state.host,
            portal_role=payload.portal_role,
            raw_token=payload.token,
            full_name=payload.full_name,
            email=payload.email,
            password=payload.password,
            enable_mfa=payload.enable_mfa,
            mfa_secret=payload.mfa_secret,
            mfa_code=payload.mfa_code,
        ),
    )
    response.set_cookie(
        key=COOKIE_NAME,
        value=result["access_token"],
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
        max_age=28800,
    )
    return result


@app.post("/api/invites/redeem")
def portal_redeem_invite(
    payload: PortalInviteRedeemPayload,
    request: Request,
    response: Response,
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    result = _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/invites/redeem",
        payload={"portal_role": body["portal_role"], "token_hash": idem.canonical_payload_hash(body["token"])},
        status_code=200,
        master_db=master_db,
        handler=lambda: wts.redeem_portal_invite_link(
            tenant_db,
            tenant_id=str(tenant["id"]),
            tenant_slug=str(tenant["slug"]),
            incoming_host=request.state.host,
            portal_role=payload.portal_role or "",
            raw_token=payload.token,
        ),
    )
    response.set_cookie(
        key=COOKIE_NAME,
        value=result["access_token"],
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
        max_age=28800,
    )
    return result


# ---------------------------------------------------------------------------
# Phase 8: Multi-Vendor Self-Registration & Operator Review / Provisioning
# ---------------------------------------------------------------------------

class VendorOnboardingCreatePayload(BaseModel):
    org_name: str = Field(..., min_length=2, max_length=200)
    slug: str = Field(..., min_length=2, max_length=48)
    tax_id: str = Field(..., min_length=2, max_length=120)
    admin_full_name: str = Field(..., min_length=2, max_length=160)
    admin_email: str = Field(..., min_length=5, max_length=255)
    invite_preference: str = Field(default="password")
    admin_password: Optional[str] = Field(default=None, max_length=200)
    bank_details: Optional[dict[str, Any]] = None
    logo_url: Optional[str] = Field(default=None, max_length=500)
    brand_primary: str = Field(default="#0F766E")
    brand_secondary: str = Field(default="#0284C7")
    brand_accent: str = Field(default="#D97706")
    plan_code: str = Field(default="pro")
    billing_cycle: str = Field(default="monthly")
    billing_cycle_other: Optional[str] = Field(default=None, max_length=120)


class VendorOnboardingReviewPayload(BaseModel):
    decision: str  # approve | reject | suspend
    reason: Optional[str] = Field(default=None, max_length=500)
    dry_run: bool = True


class PlatformLoginRequest(BaseModel):
    email: str
    password: str
    totp_code: Optional[str] = Field(default=None, max_length=16)


class PlatformChangePasswordRequest(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=200)
    new_password: str = Field(..., min_length=12, max_length=200)


class PlatformTotpVerifyRequest(BaseModel):
    code: str = Field(..., min_length=6, max_length=16)


class PlatformTotpDisableRequest(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=200)


class PlatformOperatorCreateRequest(BaseModel):
    email: str = Field(..., min_length=5, max_length=255)
    full_name: str = Field(..., min_length=2, max_length=150)
    platform_role: str = Field(default="support_readonly")


class PlatformOperatorUpdateRequest(BaseModel):
    platform_role: Optional[str] = None
    is_active: Optional[bool] = None
    reason: Optional[str] = Field(default=None, max_length=300)


class TenantSubscriptionStatusPayload(BaseModel):
    status: Optional[str] = None
    subscription_status: Optional[str] = None
    reason: Optional[str] = Field(default=None, max_length=500)
    grace_until: Optional[str] = Field(default=None, max_length=64)


class TenantProvisionPayload(BaseModel):
    slug: str = Field(..., min_length=3, max_length=50)
    org_name: str = Field(..., min_length=2, max_length=200)
    subdomain: Optional[str] = Field(default=None, max_length=128)
    plan_code: str = Field(default="pro")
    billing_cycle: str = Field(default="monthly")
    billing_cycle_other: Optional[str] = Field(default=None, max_length=120)
    trial_days: int = Field(default=0, ge=0, le=365)
    logo_url: Optional[str] = Field(default="", max_length=500)
    favicon_url: Optional[str] = Field(default="", max_length=500)
    brand_primary: str = Field(default="#0F766E")
    brand_secondary: str = Field(default="#0284C7")
    brand_accent: str = Field(default="#D97706")
    admin_email: Optional[str] = Field(default=None, max_length=255)
    admin_full_name: str = Field(default="Tenant Administrator", max_length=150)
    dry_run: bool = False
    reason: Optional[str] = Field(default=None, max_length=500)


class TenantUpdatePayload(BaseModel):
    org_name: Optional[str] = Field(default=None, max_length=200)
    logo_url: Optional[str] = Field(default=None, max_length=500)
    favicon_url: Optional[str] = Field(default=None, max_length=500)
    brand_primary: Optional[str] = None
    brand_secondary: Optional[str] = None
    brand_accent: Optional[str] = None
    plan_tier: Optional[str] = None
    billing_cycle: Optional[str] = None
    max_facilities_override: Optional[int] = None
    max_subcontractors_override: Optional[int] = None
    max_users_override: Optional[int] = None
    max_storage_mb_override: Optional[int] = None
    current_period_end: Optional[str] = None
    grace_period_ends_at: Optional[str] = None
    feature_flags: Optional[dict[str, bool]] = None
    reason: Optional[str] = Field(default=None, max_length=500)


class TenantArchivePayload(BaseModel):
    confirm_slug: str = Field(..., min_length=2, max_length=64)
    reason: str = Field(..., min_length=4, max_length=500)


class TenantUserReasonPayload(BaseModel):
    reason: str = Field(..., min_length=2, max_length=500)


class TenantUserStatusPayload(BaseModel):
    is_active: bool
    reason: str = Field(..., min_length=2, max_length=500)


class PlatformPaymentReviewPayload(BaseModel):
    decision: str  # approve | reject
    note: Optional[str] = Field(default=None, max_length=500)


class BillingPlanUpdatePayload(BaseModel):
    name: Optional[str] = Field(default=None, max_length=100)
    monthly_price_usd: Optional[float] = Field(default=None, ge=0)
    annual_price_usd: Optional[float] = Field(default=None, ge=0)
    max_facilities: Optional[int] = Field(default=None, gt=0)
    max_subcontractors: Optional[int] = Field(default=None, gt=0)
    max_users: Optional[int] = Field(default=None, gt=0)
    max_storage_mb: Optional[int] = Field(default=None, gt=0)
    features_json: Optional[dict[str, Any]] = None
    is_active: Optional[bool] = None
    reason: Optional[str] = Field(default=None, max_length=500)


class TenantBackupCreatePayload(BaseModel):
    notes: Optional[str] = Field(default=None, max_length=400)


class PlatformAnnouncementCreatePayload(BaseModel):
    title: str = Field(..., min_length=2, max_length=200)
    message: str = Field(..., min_length=2, max_length=2000)
    severity: str = Field(default="info")
    target_scope: str = Field(default="global")
    target_value: Optional[str] = Field(default=None, max_length=64)
    is_active: bool = True
    dismissible: bool = True
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None


class PlatformAnnouncementUpdatePayload(BaseModel):
    title: Optional[str] = Field(default=None, max_length=200)
    message: Optional[str] = Field(default=None, max_length=2000)
    severity: Optional[str] = None
    target_scope: Optional[str] = None
    target_value: Optional[str] = Field(default=None, max_length=64)
    is_active: Optional[bool] = None
    dismissible: Optional[bool] = None


# ---------------------------------------------------------------------------
# Strict Pydantic Response Allowlists (extra="forbid") for /api/platform/*
# ---------------------------------------------------------------------------

class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class PlatformUserOut(StrictModel):
    id: str
    email: str
    full_name: str
    role: str
    canonical_role: str
    platform_role: str
    totp_enabled: bool
    session_version: int
    host: str


class PlatformLoginOut(StrictModel):
    access_token: str
    token_type: str
    user: PlatformUserOut


class PlatformMeOut(StrictModel):
    user: PlatformUserOut


class PlatformLogoutOut(StrictModel):
    logged_out: bool


class PlatformChangePasswordOut(StrictModel):
    changed: bool
    session_version: int
    user: PlatformUserOut


class PlatformLogoutAllOut(StrictModel):
    revoked: bool
    session_version: int


class PlatformTotpSetupOut(StrictModel):
    secret: str
    otpauth_uri: str
    totp_enabled: bool


class PlatformTotpStatusOut(StrictModel):
    totp_enabled: bool


class PlatformOperatorOut(StrictModel):
    id: str
    email: str
    full_name: str
    platform_role: str
    totp_enabled: bool
    is_active: bool
    last_login_at: Optional[str] = None
    created_at: str


class PlatformOperatorsListOut(StrictModel):
    operators: list[PlatformOperatorOut]


class PlatformOperatorCreateOut(StrictModel):
    operator: PlatformOperatorOut
    temporary_password: str


class PlatformOverviewCountsOut(StrictModel):
    total: int
    active: int
    trial: int
    past_due: int
    suspended: int
    archived: int


class PlatformExpiringSubOut(StrictModel):
    slug: str
    org_name: str
    plan_tier: str
    subscription_status: str
    current_period_end: str
    days_remaining: int


class PlatformHealthOut(StrictModel):
    api_status: str
    db_latency_ms: float
    disk_total_gb: float
    disk_used_gb: float
    disk_free_gb: float
    disk_used_pct: float
    latest_backup_at: Optional[str] = None
    latest_backup_age_hours: Optional[float] = None
    backup_stale: bool = False
    backup_verified_count: int = 0
    ssl_cert_expires_at: Optional[str] = None
    ssl_days_remaining: Optional[int] = None
    ssl_subject: Optional[str] = None


class PlatformOverviewOut(StrictModel):
    tenant_counts: PlatformOverviewCountsOut
    mrr_usd: float
    arr_usd: float
    pending_onboarding_count: int
    pending_payments_count: int
    expiring_subscriptions: list[PlatformExpiringSubOut]
    aggregate_facilities: int
    aggregate_subcontractors: int
    health: PlatformHealthOut


class PlatformTenantSummaryOut(StrictModel):
    id: str
    slug: str
    subdomain: str
    db_name: str
    org_name: str
    logo_url: str
    favicon_url: str
    brand_primary: str
    brand_secondary: str
    brand_accent: str
    plan_tier: str
    billing_cycle: str
    subscription_status: str
    is_active: bool
    db_size_bytes: int
    facility_count: int
    subcontractor_count: int
    user_count: int
    max_facilities: int
    max_subcontractors: int
    max_users: int
    max_storage_mb: int
    max_facilities_override: Optional[int] = None
    max_subcontractors_override: Optional[int] = None
    max_users_override: Optional[int] = None
    max_storage_mb_override: Optional[int] = None
    current_period_end: Optional[str] = None
    grace_period_ends_at: Optional[str] = None
    last_activity_at: Optional[str] = None
    feature_flags: dict[str, bool]
    archived_at: Optional[str] = None
    archive_reason: Optional[str] = None
    created_at: str
    updated_at: str


class PlatformTenantsListOut(StrictModel):
    tenants: list[PlatformTenantSummaryOut]
    total: int
    page: int
    page_size: int


class PlatformTenantStatusBriefOut(StrictModel):
    id: str
    slug: str
    subdomain: str
    db_name: str
    org_name: str
    plan_tier: str
    subscription_status: str
    is_active: bool
    updated_at: str


class PlatformTenantStatusChangeOut(StrictModel):
    tenant: PlatformTenantStatusBriefOut


class PlatformTenantArchiveOut(StrictModel):
    slug: str
    subscription_status: str
    is_active: bool
    archived_at: str


class PlatformTenantProvisionOut(StrictModel):
    slug: str
    subdomain: str
    db_name: str
    org_name: str
    plan_code: str
    billing_cycle: str
    admin_email: str
    dry_run: bool
    db_created: bool
    lta_rates_seeded: int
    initial_admin_password: Optional[str] = None


class PlatformTenantUserOut(StrictModel):
    id: str
    email: str
    full_name: str
    role: str
    org_name: str
    is_active: bool
    created_at: str


class PlatformTenantUsersListOut(StrictModel):
    users: list[PlatformTenantUserOut]


class PlatformTenantUserResetOut(StrictModel):
    user_id: str
    email: str
    temporary_password: str
    session_version: int


class PlatformTenantUserRevokeOut(StrictModel):
    user_id: str
    revoked: bool
    session_version: int


class PlatformUsageMetricsOut(StrictModel):
    facilities: int
    subcontractors: int
    clients: int
    deliveries: int
    dispatch_trips: int
    users: int
    db_size_bytes: int
    reachable: bool


class PlatformSubscriptionDetailOut(StrictModel):
    id: Optional[str] = None
    plan_tier: str
    plan_name: str
    monthly_price_usd: float
    billing_cycle: str
    status: str
    current_period_start: Optional[str] = None
    current_period_end: Optional[str] = None
    grace_period_ends_at: Optional[str] = None


class PlatformTenantPaymentBriefOut(StrictModel):
    id: str
    amount_usd: float
    payment_method: str
    payment_method_other: Optional[str] = None
    payment_ref: Optional[str] = None
    receipt_ref: Optional[str] = None
    status: str
    notes: Optional[str] = None
    rejection_reason: Optional[str] = None
    verified_at: Optional[str] = None
    created_at: str


class PlatformAuditLogOut(StrictModel):
    id: str
    actor_email: str
    actor_role: str
    action: str
    target_tenant: Optional[str] = None
    before_state: Optional[dict[str, Any]] = None
    after_state: Optional[dict[str, Any]] = None
    reason: Optional[str] = None
    ip_address: Optional[str] = None
    request_id: Optional[str] = None
    created_at: str


class PlatformAuditLogsListOut(StrictModel):
    logs: list[PlatformAuditLogOut]
    total: int
    page: int
    page_size: int


class PlatformTenantDetailOut(StrictModel):
    tenant: PlatformTenantSummaryOut
    usage_metrics: PlatformUsageMetricsOut
    subscription: PlatformSubscriptionDetailOut
    users: list[PlatformTenantUserOut]
    payments: list[PlatformTenantPaymentBriefOut]
    recent_audit_logs: list[PlatformAuditLogOut]


class PlatformDomainVerifyOut(StrictModel):
    slug: str
    subdomain: str
    dns_resolved: bool
    resolved_ips: list[str]
    https_reachable: bool
    https_status: Optional[int] = None
    tenant_info_ok: bool
    tenant_info_org: Optional[str] = None
    og_title: Optional[str] = None
    og_image: Optional[str] = None
    checked_at: str


class PlatformPaymentOut(StrictModel):
    id: str
    tenant_id: str
    tenant_slug: str
    tenant_org_name: str
    plan_tier: str
    amount_usd: float
    currency: str = "USD"
    amount_original: Optional[float] = None
    fx_regime: str = "STANDARD"
    fx_rate_to_usd: float = 1.0
    amount_usd_equivalent: Optional[float] = None
    payment_method: str
    payment_method_other: Optional[str] = None
    wallet_provider: Optional[str] = None
    sender_name: Optional[str] = None
    sender_phone_or_wallet_id: Optional[str] = None
    transfer_ref: Optional[str] = None
    exchange_office: Optional[str] = None
    payment_ref: Optional[str] = None
    receipt_url: Optional[str] = None
    receipt_attachment_ref: Optional[str] = None
    receipt_ref: Optional[str] = None
    billing_cycle: Optional[str] = None
    status: str
    notes: Optional[str] = None
    rejection_reason: Optional[str] = None
    verified_by_email: Optional[str] = None
    verified_at: Optional[str] = None
    created_at: str


class PlatformPaymentsListOut(StrictModel):
    payments: list[PlatformPaymentOut]
    total: int
    page: int
    page_size: int


class PlatformPaymentReviewOut(StrictModel):
    payment_id: str
    status: str
    receipt_ref: Optional[str] = None
    tenant_slug: str
    tenant_status: str
    current_period_end: Optional[str] = None


class PlatformBillingPlanOut(StrictModel):
    id: int
    code: str
    name: str
    monthly_price_usd: float
    annual_price_usd: float
    max_facilities: int
    max_subcontractors: int
    max_users: int
    max_storage_mb: int
    features_json: dict[str, Any]
    is_active: bool


class PlatformPlansListOut(StrictModel):
    plans: list[PlatformBillingPlanOut]


class PlatformDbMasterOut(StrictModel):
    db_name: str
    table_count: int
    size_bytes: int
    migration_version: str


class PlatformTenantDbStatusOut(StrictModel):
    slug: str
    db_name: str
    subscription_status: str
    table_count: int
    size_bytes: int
    migration_version: str
    migration_status: str


class PlatformDbStatusOut(StrictModel):
    master_db: PlatformDbMasterOut
    active_connections: int
    tenant_databases: list[PlatformTenantDbStatusOut]


class PlatformBackupOut(StrictModel):
    id: str
    tenant_slug: str
    db_name: str
    file_path: str
    file_size_bytes: int
    sha256: Optional[str] = None
    status: str
    created_by: str
    notes: Optional[str] = None
    created_at: str


class PlatformBackupsListOut(StrictModel):
    backups: list[PlatformBackupOut]


class PlatformAnnouncementOut(StrictModel):
    id: str
    title: str
    message: str
    severity: str
    target_scope: str
    target_value: Optional[str] = None
    is_active: bool
    dismissible: bool
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None
    created_by: str
    created_at: str
    updated_at: str


class PlatformAnnouncementsListOut(StrictModel):
    announcements: list[PlatformAnnouncementOut]


class PlatformAnnouncementDeleteOut(StrictModel):
    deleted: bool
    id: str


def require_platform_operator(
    request: Request,
    master_db: DBAdapter = Depends(get_master_db),
) -> dict[str, Any]:
    token, source = extract_token_from_headers_and_cookies(request.headers, request.cookies)
    if source == "cookie":
        verify_cookie_csrf(request.method, request.headers, request.state.host)
    claims = decode_host_bound_token(token)
    role = normalize_role(str(claims.get("canonical_role") or claims.get("role") or ""))
    if role != "super_admin":
        raise HTTPException(
            status_code=403,
            detail="Access denied: super_admin role is required for platform control-plane endpoints.",
        )
    if not request.state.is_platform_root:
        raise HTTPException(
            status_code=403,
            detail="Platform control-plane endpoints must be accessed from the platform root host.",
        )
    token_host = normalize_host(str(claims.get("host") or ""))
    request_host = normalize_host(request.state.host)
    if not token_host or token_host != request_host:
        raise HTTPException(
            status_code=403,
            detail="Session host mismatch for platform super_admin token.",
        )
    sub = str(claims.get("sub") or "").strip()
    if not sub:
        raise HTTPException(status_code=401, detail="Invalid super_admin session subject.")
    admin_row = master_db.fetch_one(
        """
        SELECT id, email, full_name, platform_role, session_version, totp_enabled, is_active
        FROM super_admins
        WHERE id = :uid
        """,
        {"uid": sub},
    )
    if not admin_row or not bool(admin_row.get("is_active")):
        raise HTTPException(status_code=401, detail="Super admin account is missing or inactive.")

    db_sv = int(admin_row.get("session_version") or 1)
    token_sv = claims.get("sv")
    if token_sv is not None and int(token_sv) != db_sv:
        raise HTTPException(status_code=401, detail="Session has been revoked; please sign in again.")
    if token_sv is None and db_sv > 1:
        raise HTTPException(status_code=401, detail="Session has been revoked; please sign in again.")

    return {
        "sub": str(admin_row["id"]),
        "id": str(admin_row["id"]),
        "email": str(admin_row["email"]),
        "full_name": str(admin_row["full_name"]),
        "role": "super_admin",
        "canonical_role": "super_admin",
        "platform_role": str(admin_row.get("platform_role") or "owner"),
        "totp_enabled": bool(admin_row.get("totp_enabled")),
        "session_version": db_sv,
        "host": request.state.host,
    }


def require_platform_roles(*allowed_platform_roles: str):
    allowed = set(allowed_platform_roles)

    def _guard(actor: dict[str, Any] = Depends(require_platform_operator)) -> dict[str, Any]:
        p_role = str(actor.get("platform_role") or "owner")
        if p_role not in allowed:
            raise HTTPException(
                status_code=403,
                detail=f"Insufficient platform role '{p_role}'. Required: {sorted(allowed)}.",
            )
        return actor

    return _guard


def _format_platform_user(actor: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(actor["id"]),
        "email": str(actor["email"]),
        "full_name": str(actor["full_name"]),
        "role": "super_admin",
        "canonical_role": "super_admin",
        "platform_role": str(actor.get("platform_role") or "owner"),
        "totp_enabled": bool(actor.get("totp_enabled")),
        "session_version": int(actor.get("session_version") or 1),
        "host": str(actor.get("host") or ""),
    }


@app.post("/api/platform/auth/login", response_model=PlatformLoginOut)
def platform_super_admin_login(
    payload: PlatformLoginRequest,
    request: Request,
    response: Response,
    master_db: DBAdapter = Depends(get_master_db),
):
    if not request.state.is_platform_root:
        raise HTTPException(
            status_code=403,
            detail="Platform super_admin login is only permitted on the platform root host.",
        )
    client_ip = _extract_client_ip(request)
    clean_email = (payload.email or "").strip().lower()
    platform_svc.check_login_rate_limit("platform", client_ip, clean_email)

    if not clean_email or not payload.password or not str(payload.password).strip():
        platform_svc.record_login_failure("platform", client_ip, clean_email)
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    admin_row = master_db.fetch_one(
        """
        SELECT id, email, password_hash, full_name, platform_role, session_version,
               totp_secret, totp_enabled, is_active
        FROM super_admins
        WHERE lower(email) = :email
        """,
        {"email": clean_email},
    )
    if not admin_row or not bool(admin_row.get("is_active")):
        platform_svc.record_login_failure("platform", client_ip, clean_email)
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    stored_hash = str(admin_row.get("password_hash") or "")
    if not stored_hash.startswith("scrypt$") or not verify_password_scrypt(payload.password, stored_hash):
        platform_svc.record_login_failure("platform", client_ip, clean_email)
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    if bool(admin_row.get("totp_enabled")):
        totp_secret = str(admin_row.get("totp_secret") or "")
        if not payload.totp_code or not platform_svc.verify_totp_code(totp_secret, payload.totp_code):
            platform_svc.record_login_failure("platform", client_ip, clean_email)
            raise HTTPException(status_code=401, detail="Invalid email or password.")

    platform_svc.clear_login_failures("platform", client_ip, clean_email)
    sv = int(admin_row.get("session_version") or 1)
    master_db.execute(
        "UPDATE super_admins SET last_login_at = :now WHERE id = :uid",
        {"now": platform_svc._now_iso(), "uid": str(admin_row["id"])},
    )
    master_db.commit()

    token = create_host_bound_token(
        user_id=str(admin_row["id"]),
        email=str(admin_row["email"]),
        full_name=str(admin_row["full_name"]),
        role="super_admin",
        tenant_id="platform",
        tenant_slug="platform",
        host=request.state.host,
        session_version=sv,
    )
    response.set_cookie(
        key=COOKIE_NAME,
        value=token,
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
        max_age=28800,
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": str(admin_row["id"]),
            "email": str(admin_row["email"]),
            "full_name": str(admin_row["full_name"]),
            "role": "super_admin",
            "canonical_role": "super_admin",
            "platform_role": str(admin_row.get("platform_role") or "owner"),
            "totp_enabled": bool(admin_row.get("totp_enabled")),
            "session_version": sv,
            "host": request.state.host,
        },
    }


@app.get("/api/platform/auth/me", response_model=PlatformMeOut)
def platform_super_admin_me(
    actor: dict[str, Any] = Depends(require_platform_operator),
):
    return {"user": _format_platform_user(actor)}


@app.post("/api/platform/auth/logout", response_model=PlatformLogoutOut)
def platform_super_admin_logout(response: Response):
    response.delete_cookie(COOKIE_NAME, path="/", samesite="lax", secure=True, httponly=True)
    return {"logged_out": True}


@app.post("/api/platform/auth/change-password", response_model=PlatformChangePasswordOut)
def platform_super_admin_change_password(
    payload: PlatformChangePasswordRequest,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    updated = platform_svc.change_super_admin_password(
        master_db,
        actor=actor,
        current_password=payload.current_password,
        new_password=payload.new_password,
        ip_address=_extract_client_ip(request),
    )
    new_token = create_host_bound_token(
        user_id=updated["id"],
        email=updated["email"],
        full_name=updated["full_name"],
        role="super_admin",
        tenant_id="platform",
        tenant_slug="platform",
        host=request.state.host,
        session_version=updated["session_version"],
    )
    response.set_cookie(
        key=COOKIE_NAME,
        value=new_token,
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
        max_age=28800,
    )
    return {
        "changed": True,
        "session_version": updated["session_version"],
        "user": {
            "id": updated["id"],
            "email": updated["email"],
            "full_name": updated["full_name"],
            "role": "super_admin",
            "canonical_role": "super_admin",
            "platform_role": updated["platform_role"],
            "totp_enabled": bool(actor.get("totp_enabled")),
            "session_version": updated["session_version"],
            "host": request.state.host,
        },
    }


@app.post("/api/platform/auth/logout-all", response_model=PlatformLogoutAllOut)
def platform_super_admin_logout_all(
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    res = platform_svc.logout_all_super_admin_sessions(
        master_db,
        actor=actor,
        ip_address=_extract_client_ip(request),
    )
    response.delete_cookie(COOKIE_NAME, path="/", samesite="lax", secure=True, httponly=True)
    return res


@app.post("/api/platform/auth/totp/setup", response_model=PlatformTotpSetupOut)
def platform_super_admin_totp_setup(
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.setup_super_admin_totp(
        master_db, actor=actor, ip_address=_extract_client_ip(request)
    )


@app.post("/api/platform/auth/totp/verify", response_model=PlatformTotpStatusOut)
def platform_super_admin_totp_verify(
    payload: PlatformTotpVerifyRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.verify_super_admin_totp(
        master_db, actor=actor, code=payload.code, ip_address=_extract_client_ip(request)
    )


@app.post("/api/platform/auth/totp/disable", response_model=PlatformTotpStatusOut)
def platform_super_admin_totp_disable(
    payload: PlatformTotpDisableRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.disable_super_admin_totp(
        master_db,
        actor=actor,
        current_password=payload.current_password,
        ip_address=_extract_client_ip(request),
    )


@app.get("/api/platform/operators", response_model=PlatformOperatorsListOut)
def platform_list_operators(
    _actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return {"operators": platform_svc.list_platform_operators(master_db)}


@app.post("/api/platform/operators", status_code=201, response_model=PlatformOperatorCreateOut)
def platform_create_operator(
    payload: PlatformOperatorCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.create_platform_operator(
        master_db,
        actor=actor,
        email=payload.email,
        full_name=payload.full_name,
        platform_role=payload.platform_role,
        ip_address=_extract_client_ip(request),
    )


@app.patch("/api/platform/operators/{operator_id}", response_model=PlatformOperatorOut)
def platform_update_operator(
    operator_id: str,
    payload: PlatformOperatorUpdateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.update_platform_operator(
        master_db,
        actor=actor,
        operator_id=operator_id,
        platform_role=payload.platform_role,
        is_active=payload.is_active,
        reason=payload.reason,
        ip_address=_extract_client_ip(request),
    )


@app.get("/api/platform/overview", response_model=PlatformOverviewOut)
def platform_overview(
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.get_platform_overview(master_db, tenant_manager)


@app.get("/api/platform/tenants", response_model=PlatformTenantsListOut)
def platform_list_tenants(
    q: Optional[str] = Query(default=None),
    status: Optional[str] = Query(default=None),
    plan: Optional[str] = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=25, ge=1, le=100),
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.list_platform_tenants(
        master_db,
        tenant_manager,
        q=q,
        status=status,
        plan=plan,
        page=page,
        page_size=page_size,
    )


@app.post("/api/platform/tenants", status_code=201, response_model=PlatformTenantProvisionOut)
def platform_provision_tenant(
    payload: TenantProvisionPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope="platform",
        endpoint="POST:/api/platform/tenants",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: platform_svc.provision_platform_tenant(
            master_db,
            tenant_manager,
            actor=actor,
            payload=body,
            ip_address=_extract_client_ip(request),
        ),
    )


@app.get("/api/platform/tenants/{slug}", response_model=PlatformTenantDetailOut)
def platform_get_tenant_detail(
    slug: str,
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.get_platform_tenant_detail(master_db, tenant_manager, slug)


@app.patch("/api/platform/tenants/{slug}", response_model=PlatformTenantDetailOut)
def platform_update_tenant(
    slug: str,
    payload: TenantUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner", "billing_ops")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.update_platform_tenant(
        master_db,
        tenant_manager,
        actor=actor,
        slug=slug,
        payload=payload.model_dump(exclude_unset=True),
        ip_address=_extract_client_ip(request),
    )


@app.patch("/api/platform/tenants/{slug}/subscription-status", response_model=PlatformTenantStatusChangeOut)
def platform_update_tenant_subscription_status(
    slug: str,
    payload: TenantSubscriptionStatusPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner", "billing_ops")),
    master_db: DBAdapter = Depends(get_master_db),
):
    next_status = payload.status or payload.subscription_status or ""
    updated = platform_svc.update_tenant_subscription_status(
        master_db,
        tenant_manager,
        actor=actor,
        slug=slug,
        next_status=next_status,
        reason=payload.reason or "",
        grace_until=payload.grace_until,
        ip_address=_extract_client_ip(request),
    )
    return {"tenant": updated}


@app.post("/api/platform/tenants/{slug}/archive", response_model=PlatformTenantArchiveOut)
def platform_archive_tenant(
    slug: str,
    payload: TenantArchivePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.archive_platform_tenant(
        master_db,
        tenant_manager,
        actor=actor,
        slug=slug,
        confirm_slug=payload.confirm_slug,
        reason=payload.reason,
        ip_address=_extract_client_ip(request),
    )


@app.get("/api/platform/tenants/{slug}/users", response_model=PlatformTenantUsersListOut)
def platform_list_tenant_users(
    slug: str,
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return {"users": platform_svc.list_tenant_users(master_db, tenant_manager, slug)}


@app.post(
    "/api/platform/tenants/{slug}/users/{user_id}/reset-password",
    response_model=PlatformTenantUserResetOut,
)
def platform_reset_tenant_user_password(
    slug: str,
    user_id: str,
    payload: TenantUserReasonPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.reset_tenant_user_password(
        master_db,
        tenant_manager,
        actor=actor,
        slug=slug,
        user_id=user_id,
        reason=payload.reason,
        ip_address=_extract_client_ip(request),
    )


@app.patch(
    "/api/platform/tenants/{slug}/users/{user_id}/status",
    response_model=PlatformTenantUserOut,
)
def platform_update_tenant_user_status(
    slug: str,
    user_id: str,
    payload: TenantUserStatusPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.update_tenant_user_status(
        master_db,
        tenant_manager,
        actor=actor,
        slug=slug,
        user_id=user_id,
        is_active=payload.is_active,
        reason=payload.reason,
        ip_address=_extract_client_ip(request),
    )


@app.post(
    "/api/platform/tenants/{slug}/users/{user_id}/revoke-sessions",
    response_model=PlatformTenantUserRevokeOut,
)
def platform_revoke_tenant_user_sessions(
    slug: str,
    user_id: str,
    payload: TenantUserReasonPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.revoke_tenant_user_sessions(
        master_db,
        tenant_manager,
        actor=actor,
        slug=slug,
        user_id=user_id,
        reason=payload.reason,
        ip_address=_extract_client_ip(request),
    )


@app.post("/api/platform/tenants/{slug}/verify-domain", response_model=PlatformDomainVerifyOut)
def platform_verify_tenant_domain(
    slug: str,
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.verify_tenant_domain(master_db, slug)


@app.get("/api/platform/payments", response_model=PlatformPaymentsListOut)
def platform_list_payments(
    status: Optional[str] = Query(default=None),
    payment_method: Optional[str] = Query(default=None),
    tenant_slug: Optional[str] = Query(default=None),
    date_from: Optional[str] = Query(default=None),
    date_to: Optional[str] = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=200),
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.list_platform_payments(
        master_db,
        status=status,
        payment_method=payment_method,
        tenant_slug=tenant_slug,
        date_from=date_from,
        date_to=date_to,
        page=page,
        page_size=page_size,
    )


@app.get("/api/platform/payments/export")
def platform_export_payments_csv(
    status: Optional[str] = Query(default=None),
    payment_method: Optional[str] = Query(default=None),
    tenant_slug: Optional[str] = Query(default=None),
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    csv_body = platform_svc.export_platform_payments_csv(
        master_db,
        status=status,
        payment_method=payment_method,
        tenant_slug=tenant_slug,
    )
    return Response(
        content=csv_body,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="wts_platform_payments.csv"'},
    )


@app.post("/api/platform/payments/{payment_id}/review", response_model=PlatformPaymentReviewOut)
def platform_review_payment(
    payment_id: str,
    payload: PlatformPaymentReviewPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_platform_roles("owner", "billing_ops")),
    master_db: DBAdapter = Depends(get_master_db),
):
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope="platform",
        endpoint=f"POST:/api/platform/payments/{payment_id}/review",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: platform_svc.review_platform_payment(
            master_db,
            tenant_manager,
            actor=actor,
            payment_id=payment_id,
            decision=payload.decision,
            note=payload.note,
            ip_address=_extract_client_ip(request),
        ),
    )


@app.get("/api/platform/plans", response_model=PlatformPlansListOut)
def platform_list_plans(
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return {"plans": platform_svc.list_billing_plans(master_db)}


@app.patch("/api/platform/plans/{plan_code}", response_model=PlatformBillingPlanOut)
def platform_update_plan(
    plan_code: str,
    payload: BillingPlanUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner", "billing_ops")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.update_billing_plan(
        master_db,
        actor=actor,
        plan_code=plan_code,
        payload=payload.model_dump(exclude_unset=True),
        ip_address=_extract_client_ip(request),
    )


@app.get("/api/platform/db/status", response_model=PlatformDbStatusOut)
def platform_db_status(
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.get_platform_db_status(master_db, tenant_manager)


@app.post("/api/platform/tenants/{slug}/backup", status_code=201, response_model=PlatformBackupOut)
def platform_create_tenant_backup(
    slug: str,
    payload: TenantBackupCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.create_tenant_backup(
        master_db,
        actor=actor,
        slug=slug,
        notes=payload.notes,
        ip_address=_extract_client_ip(request),
    )


@app.get("/api/platform/backups", response_model=PlatformBackupsListOut)
def platform_list_backups(
    tenant_slug: Optional[str] = Query(default=None),
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return {"backups": platform_svc.list_platform_backups(master_db, tenant_slug=tenant_slug)}


@app.get("/api/platform/announcements", response_model=PlatformAnnouncementsListOut)
def platform_list_announcements(
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return {"announcements": platform_svc.list_platform_announcements(master_db)}


@app.post("/api/platform/announcements", status_code=201, response_model=PlatformAnnouncementOut)
def platform_create_announcement(
    payload: PlatformAnnouncementCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner", "billing_ops")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.create_platform_announcement(
        master_db,
        actor=actor,
        payload=payload.model_dump(),
        ip_address=_extract_client_ip(request),
    )


@app.patch("/api/platform/announcements/{announcement_id}", response_model=PlatformAnnouncementOut)
def platform_update_announcement(
    announcement_id: str,
    payload: PlatformAnnouncementUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner", "billing_ops")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.update_platform_announcement(
        master_db,
        actor=actor,
        announcement_id=announcement_id,
        payload=payload.model_dump(exclude_unset=True),
        ip_address=_extract_client_ip(request),
    )


@app.delete("/api/platform/announcements/{announcement_id}", response_model=PlatformAnnouncementDeleteOut)
def platform_delete_announcement(
    announcement_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner", "billing_ops")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.delete_platform_announcement(
        master_db,
        actor=actor,
        announcement_id=announcement_id,
        ip_address=_extract_client_ip(request),
    )


@app.get("/api/platform/audit-logs", response_model=PlatformAuditLogsListOut)
def platform_list_audit_logs(
    actor_email: Optional[str] = Query(default=None),
    action: Optional[str] = Query(default=None),
    target_tenant: Optional[str] = Query(default=None),
    date_from: Optional[str] = Query(default=None),
    date_to: Optional[str] = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=200),
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.list_platform_audit_logs(
        master_db,
        actor_email=actor_email,
        action=action,
        target_tenant=target_tenant,
        date_from=date_from,
        date_to=date_to,
        page=page,
        page_size=page_size,
    )


@app.get("/api/platform/audit-logs/export")
def platform_export_audit_logs_csv(
    actor_email: Optional[str] = Query(default=None),
    action: Optional[str] = Query(default=None),
    target_tenant: Optional[str] = Query(default=None),
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    csv_body = platform_svc.export_platform_audit_logs_csv(
        master_db,
        actor_email=actor_email,
        action=action,
        target_tenant=target_tenant,
    )
    return Response(
        content=csv_body,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="wts_platform_audit_logs.csv"'},
    )


@app.post("/api/onboarding/requests", status_code=201)
def public_submit_vendor_onboarding(
    payload: VendorOnboardingCreatePayload,
    request: Request,
    master_db: DBAdapter = Depends(get_master_db),
):
    client_ip = _extract_client_ip(request)
    rate_key = f"{client_ip}:{payload.admin_email.strip().lower()}"
    return onboarding_svc.submit_vendor_onboarding_request(
        master_db,
        payload=payload.model_dump(),
        rate_limit_key=rate_key,
    )


@app.get("/api/platform/onboarding/requests")
def platform_list_vendor_onboarding(
    status: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return {
        "requests": onboarding_svc.list_vendor_onboarding_requests(
            master_db,
            actor=actor,
            status=status,
        )
    }


@app.post("/api/platform/onboarding/requests/{request_id}/review")
def platform_review_vendor_onboarding(
    request_id: str,
    payload: VendorOnboardingReviewPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    body = payload.model_dump()

    def _do():
        res = onboarding_svc.review_vendor_onboarding_request(
            master_db,
            request_id=request_id,
            actor=actor,
            decision=payload.decision,
            reason=payload.reason,
            dry_run=payload.dry_run,
        )
        platform_svc.write_platform_audit_log(
            master_db,
            actor=actor,
            action=f"onboarding.{payload.decision.strip().lower()}",
            target_tenant=str((res.get("request") or {}).get("slug") or "") or None,
            after_state={"request_id": request_id, "decision": payload.decision, "dry_run": payload.dry_run},
            reason=payload.reason or f"Reviewed onboarding request {request_id}",
            ip_address=_extract_client_ip(request),
        )
        master_db.commit()
        return res

    return _run_idempotent(
        request,
        response,
        scope="platform",
        endpoint=f"POST:/api/platform/onboarding/requests/{request_id}/review",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=_do,
    )


# ---------------------------------------------------------------------------
# Phase 10: Scoped Media Control Panel, Safe PPTX Parser, Manifest Validation,
#           User Profile & Self-Service Password Reset
# ---------------------------------------------------------------------------


class MediaAssetPayload(BaseModel):
    id: Optional[str] = Field(default=None, max_length=80)
    scope: Optional[str] = Field(default=None, max_length=32)
    surface: str = Field(default="vendor_home", max_length=48)
    media_type: str = Field(default="image", max_length=24)
    target_role: str = Field(default="all", max_length=48)
    title_en: str = Field(..., min_length=1, max_length=180)
    title_ar: str = Field(default="", max_length=180)
    caption_en: str = Field(default="", max_length=400)
    caption_ar: str = Field(default="", max_length=400)
    alt_en: str = Field(default="", max_length=240)
    alt_ar: str = Field(default="", max_length=240)
    media_url: str = Field(default="", max_length=500)
    cta_label_en: str = Field(default="", max_length=80)
    cta_label_ar: str = Field(default="", max_length=80)
    cta_url: str = Field(default="", max_length=500)
    motion_mode: str = Field(default="panoramic_ken_burns", max_length=48)
    duration_sec: int = Field(default=6, ge=2, le=60)
    sort_order: int = Field(default=0, ge=0, le=9999)
    published: bool = True
    slides: list[dict[str, Any]] = Field(default_factory=list)
    internal_notes: str = Field(default="", max_length=500)


class ManifestValidatePayload(BaseModel):
    manifest: dict[str, Any]


class ProfileUpdatePayload(BaseModel):
    display_name: Optional[str] = Field(default=None, max_length=120)
    locale: Optional[str] = Field(default=None, max_length=8)
    timezone: Optional[str] = Field(default=None, max_length=64)
    avatar_initials: Optional[str] = Field(default=None, max_length=3)
    notifications: Optional[dict[str, Any]] = None
    theme: Optional[dict[str, Any]] = None


class PasswordChangePayload(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=200)
    new_password: str = Field(..., min_length=1, max_length=200)
    sign_out_other_devices: bool = True


class PasswordResetRequestPayload(BaseModel):
    email: str = Field(..., min_length=3, max_length=255)


class PasswordResetConfirmPayload(BaseModel):
    token: str = Field(..., min_length=8, max_length=256)
    new_password: str = Field(..., min_length=1, max_length=200)


@app.get("/api/public/platform-media")
def public_list_platform_media(master_db: DBAdapter = Depends(get_master_db)):
    return {"assets": media_svc.list_platform_media(master_db, published_only=True)}


@app.get("/api/platform/media")
def platform_list_all_media(
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return {"assets": media_svc.list_platform_media(master_db, published_only=False)}


@app.post("/api/platform/media")
def platform_upsert_media(
    payload: MediaAssetPayload,
    actor: dict[str, Any] = Depends(require_platform_roles("owner")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return media_svc.upsert_platform_media(master_db, actor=actor, payload=payload.model_dump())


@app.post("/api/media/validate-pptx")
async def validate_pptx_upload(
    file: UploadFile = File(...),
    _actor: dict[str, Any] = Depends(require_roles("vendor_admin", "super_admin")),
):
    raw = await file.read()
    meta = media_svc.validate_media_upload(
        file.filename or "deck.pptx",
        file.content_type or "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        raw,
    )
    if meta["media_type"] != "pptx":
        raise HTTPException(status_code=400, detail="Only .pptx archives are accepted on this endpoint.")
    parsed = media_svc.parse_pptx_safely(raw)
    return {"meta": meta, "parsed": parsed}


@app.get("/api/media")
def list_scoped_tenant_media(
    request: Request,
    surface: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "assets": media_svc.list_tenant_media(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            surface=surface,
        )
    }


@app.post("/api/media")
def upsert_scoped_tenant_media(
    payload: MediaAssetPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return media_svc.upsert_tenant_media(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(),
    )


@app.delete("/api/media/{asset_id}")
def delete_scoped_tenant_media(
    asset_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return media_svc.delete_tenant_media(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        asset_id=asset_id,
    )


@app.post("/api/media/manifest/validate")
def validate_theme_slide_manifest(
    payload: ManifestValidatePayload,
    _actor: dict[str, Any] = Depends(require_roles("vendor_admin", "super_admin")),
):
    return media_svc.validate_manifest_import(payload.manifest)


@app.get("/api/profile")
def get_my_profile(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return media_svc.get_or_create_profile(tenant_db, tenant_id=str(tenant["id"]), actor=actor)


@app.put("/api/profile")
def update_my_profile(
    payload: ProfileUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return media_svc.update_profile(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(exclude_none=True),
    )


@app.post("/api/profile/change-password")
def change_my_password(
    payload: PasswordChangePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    res = media_svc.change_own_password(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        current_password=payload.current_password,
        new_password=payload.new_password,
        sign_out_other_devices=payload.sign_out_other_devices,
    )
    new_token = _reissue_session_cookie_after_rotation(
        response=response,
        actor=actor,
        tenant=tenant,
        host=request.state.host,
        session_version=int(res["session_version"]),
    )
    return {**res, "access_token": new_token, "token_type": "bearer"}


@app.post("/api/auth/password-reset/request")
def request_self_service_password_reset(
    payload: PasswordResetRequestPayload,
    request: Request,
):
    tenant, tenant_db = require_tenant_context(request)
    client_ip = request.client.host if request.client else "unknown"
    clean_email = payload.email.strip().lower()
    known_user_id: Optional[str] = None
    try:
        user_row = tenant_db.fetch_one(
            "SELECT id FROM users WHERE lower(email) = :email",
            {"email": clean_email},
        )
        if user_row and user_row.get("id"):
            known_user_id = str(user_row["id"])
    except Exception:
        known_user_id = None

    res = media_svc.request_password_reset(
        tenant_db,
        tenant_id=str(tenant["id"]),
        host=request.state.host,
        email=clean_email,
        known_user_id=known_user_id,
        rate_limit_key=f"{client_ip}:{clean_email}",
    )
    # Never leak raw_token or account existence over public HTTP.
    return {"ok": True, "message": res["message"]}


@app.post("/api/auth/password-reset/confirm")
def confirm_self_service_password_reset(
    payload: PasswordResetConfirmPayload,
    request: Request,
):
    tenant, tenant_db = require_tenant_context(request)
    return media_svc.confirm_password_reset(
        tenant_db,
        tenant_id=str(tenant["id"]),
        host=request.state.host,
        raw_token=payload.token,
        new_password=payload.new_password,
    )


# ---------------------------------------------------------------------------
# Phase 11: Zero-Knowledge Party Chats, Evidence Attachments, Omnichannel
#           Email/WhatsApp, External Share Links & SSRF-Guarded Webhooks
# ---------------------------------------------------------------------------


class ChatThreadCreatePayload(BaseModel):
    target_role: str = Field(..., max_length=48)
    target_party_id: str = Field(default="", max_length=80)
    title_en: str = Field(..., min_length=1, max_length=180)
    title_ar: str = Field(default="", max_length=180)
    link_type: str = Field(default="", max_length=48)
    link_id: str = Field(default="", max_length=80)
    allow_client_beneficiary: bool = False
    same_client_scope: bool = False


class ChatMessageCreatePayload(BaseModel):
    body: str = Field(..., min_length=1, max_length=4000)
    message_type: str = Field(default="text", max_length=24)
    is_compliance_pinned: bool = False


class ChatMessageEditPayload(BaseModel):
    new_body: str = Field(..., min_length=1, max_length=4000)


class EvidenceFormLinkPayload(BaseModel):
    form_code: str = Field(..., max_length=24)
    record_id: str = Field(..., max_length=80)


class CommsProviderConfigPayload(BaseModel):
    channel: str = Field(..., max_length=24)
    provider_name: str = Field(default="", max_length=80)
    sender_identity: str = Field(default="", max_length=160)
    api_secret: Optional[str] = Field(default=None, max_length=500)
    enabled: bool = True


class CommsDispatchPayload(BaseModel):
    channel: str = Field(..., max_length=24)
    template_key: str = Field(..., max_length=48)
    recipient_role: str = Field(..., max_length=48)
    recipient_address: str = Field(..., max_length=180)
    locale: str = Field(default="en", max_length=8)
    context: dict[str, Any] = Field(default_factory=dict)
    is_urgent_safety: bool = False
    quiet_hours_active: bool = False


class ShareLinkCreatePayload(BaseModel):
    artifact_type: str = Field(..., max_length=48)
    artifact_id: str = Field(..., max_length=80)
    ttl_hours: int = Field(default=24, ge=1, le=168)
    passcode: Optional[str] = Field(default=None, max_length=64)
    max_views: int = Field(default=20, ge=1, le=500)
    watermark_text: Optional[str] = Field(default=None, max_length=120)


class ShareLinkAccessPayload(BaseModel):
    token: str = Field(..., min_length=8, max_length=256)
    passcode: Optional[str] = Field(default=None, max_length=64)


class WebhookCreatePayload(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    target_url: str = Field(..., min_length=8, max_length=500)
    events: list[str] = Field(default_factory=list)


class WebhookTestDispatchPayload(BaseModel):
    event_type: str = Field(default="capa.opened", max_length=48)
    payload: dict[str, Any] = Field(default_factory=dict)
    simulate_failure: bool = False


@app.get("/api/chat/threads")
def list_chat_threads(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {"threads": comms_svc.list_authorized_threads(tenant_db, tenant_id=str(tenant["id"]), actor=actor)}


@app.post("/api/chat/threads", status_code=201)
def create_chat_thread_route(
    payload: ChatThreadCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.create_chat_thread(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        target_role=payload.target_role,
        target_party_id=payload.target_party_id,
        title_en=payload.title_en,
        title_ar=payload.title_ar,
        link_type=payload.link_type,
        link_id=payload.link_id,
        allow_client_beneficiary=payload.allow_client_beneficiary,
        same_client_scope=payload.same_client_scope,
    )


@app.get("/api/chat/threads/{thread_id}/messages")
def get_chat_thread_messages(
    thread_id: str,
    request: Request,
    q: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "messages": comms_svc.list_thread_messages(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            thread_id=thread_id,
            search=q,
        )
    }


@app.post("/api/chat/threads/{thread_id}/messages", status_code=201)
def post_chat_thread_message(
    thread_id: str,
    payload: ChatMessageCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.post_chat_message(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        thread_id=thread_id,
        body=payload.body,
        message_type=payload.message_type,
        is_compliance_pinned=payload.is_compliance_pinned,
    )


@app.patch("/api/chat/messages/{message_id}")
def edit_chat_message_route(
    message_id: str,
    payload: ChatMessageEditPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.edit_chat_message_immutable(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        message_id=message_id,
        new_body=payload.new_body,
    )


@app.post("/api/chat/threads/{thread_id}/attachments", status_code=201)
async def upload_chat_attachment_route(
    thread_id: str,
    request: Request,
    message_id: str = Query(...),
    exif_scrubbed: bool = Query(default=True),
    watermark_tag: str = Query(default=""),
    file: UploadFile = File(...),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    raw = await file.read()
    return comms_svc.record_chat_attachment(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        thread_id=thread_id,
        message_id=message_id,
        filename=file.filename or "evidence.bin",
        mime_type=file.content_type or "",
        content=raw,
        exif_scrubbed=exif_scrubbed,
        watermark_tag=watermark_tag,
    )


@app.post("/api/chat/attachments/{attachment_id}/link-form")
def link_chat_evidence_to_form(
    attachment_id: str,
    payload: EvidenceFormLinkPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.link_evidence_to_form(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        attachment_id=attachment_id,
        form_code=payload.form_code,
        record_id=payload.record_id,
    )


@app.get("/api/chat/attachments/{attachment_id}/download")
def download_chat_attachment_route(
    attachment_id: str,
    request: Request,
    exp: Optional[int] = Query(default=None),
    sig: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.get_signed_chat_attachment(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        attachment_id=attachment_id,
        exp=exp,
        sig=sig,
    )


@app.get("/api/chat/compliance-bundle")
def export_chat_compliance_bundle(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.export_compliance_bundle_manifest(
        tenant_db, tenant_id=str(tenant["id"]), actor=actor
    )


@app.put("/api/comms/providers")
def configure_comms_provider(
    payload: CommsProviderConfigPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.save_comms_provider_config(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        channel=payload.channel,
        provider_name=payload.provider_name,
        sender_identity=payload.sender_identity,
        api_secret=payload.api_secret,
        enabled=payload.enabled,
    )


@app.post("/api/comms/dispatch")
def dispatch_comms_notification(
    payload: CommsDispatchPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.queue_notification_dispatch(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        channel=payload.channel,
        template_key=payload.template_key,
        recipient_role=payload.recipient_role,
        recipient_address=payload.recipient_address,
        locale=payload.locale,
        context=payload.context,
        is_urgent_safety=payload.is_urgent_safety,
        quiet_hours_active=payload.quiet_hours_active,
    )


@app.post("/api/share-links", status_code=201)
def create_share_link_route(
    payload: ShareLinkCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.create_external_share_link(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        artifact_type=payload.artifact_type,
        artifact_id=payload.artifact_id,
        ttl_hours=payload.ttl_hours,
        passcode=payload.passcode,
        max_views=payload.max_views,
        watermark_text=payload.watermark_text,
    )


@app.post("/api/public/share-links/access")
def access_share_link_route(
    payload: ShareLinkAccessPayload,
    request: Request,
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.access_external_share_link(
        tenant_db,
        tenant_id=str(tenant["id"]),
        raw_token=payload.token,
        passcode=payload.passcode,
    )


@app.post("/api/share-links/{link_id}/revoke")
def revoke_share_link_route(
    link_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.revoke_external_share_link(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        link_id=link_id,
    )


@app.post("/api/webhooks", status_code=201)
def create_webhook_route(
    payload: WebhookCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.create_webhook_subscription(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        name=payload.name,
        target_url=payload.target_url,
        events=payload.events,
    )


@app.post("/api/webhooks/{subscription_id}/dispatch")
def dispatch_webhook_route(
    subscription_id: str,
    payload: WebhookTestDispatchPayload,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return comms_svc.enqueue_webhook_delivery(
        tenant_db,
        tenant_id=str(tenant["id"]),
        subscription_id=subscription_id,
        event_type=payload.event_type,
        payload=payload.payload,
        simulate_failure=payload.simulate_failure,
    )


# ---------------------------------------------------------------------------
# Phase 12: Unified Data Control Panel, YER/FX Engine, Local Wallets & Guardrails
# ---------------------------------------------------------------------------


class FxRateUpsertPayload(BaseModel):
    quote_currency: str
    fx_regime: str = "STANDARD"
    rate_to_usd: float = Field(..., gt=0)
    effective_at: Optional[str] = None
    source: Optional[str] = Field(default="platform_admin", max_length=120)
    notes: Optional[str] = Field(default=None, max_length=500)


class TenantErpSettingsUpdatePayload(BaseModel):
    default_language: Optional[str] = None
    default_currency: Optional[str] = None
    default_fx_regime: Optional[str] = None
    weekend_days: Optional[str] = None
    default_tanker_capacity_l: Optional[int] = Field(default=None, ge=1000, le=200000)
    auto_lock_accounting_months: Optional[bool] = None
    auto_approve_self_registration: Optional[bool] = None
    focal_point_email: Optional[str] = Field(default=None, max_length=255)
    focal_point_phone: Optional[str] = Field(default=None, max_length=64)
    whatsapp_alerts_enabled: Optional[bool] = None
    payment_wallets: Optional[dict[str, str]] = None
    fx_overrides: Optional[dict[str, float]] = None
    reconciliation_tolerance_pct: Optional[float] = Field(default=None, ge=0, le=100)
    reconciliation_tolerance_m3: Optional[float] = Field(default=None, ge=0)
    dual_approval_threshold_usd: Optional[float] = Field(default=None, ge=0)
    annual_budget_cap_usd: Optional[float] = Field(default=None, ge=0)


class OperationalItemCreatePayload(BaseModel):
    item_type: str
    code: str = Field(..., min_length=1, max_length=80)
    name: str = Field(..., min_length=1, max_length=255)
    name_ar: Optional[str] = Field(default=None, max_length=255)
    description: Optional[str] = Field(default=None, max_length=2000)
    unit: str = Field(default="m3", max_length=32)
    qty: float = Field(default=0, ge=0)
    unit_price: float = Field(default=0, ge=0)
    currency: str = Field(default="USD", max_length=8)
    fx_regime: Optional[str] = Field(default=None, max_length=24)
    status: str = Field(default="active", max_length=32)
    accounting_period: Optional[str] = Field(default=None, max_length=7)
    source_table: Optional[str] = Field(default=None, max_length=64)
    source_record_id: Optional[str] = Field(default=None, max_length=120)
    metadata: Optional[dict[str, Any]] = None


class OperationalItemPatchPayload(BaseModel):
    version: int = Field(..., ge=1)
    name: Optional[str] = Field(default=None, max_length=255)
    name_ar: Optional[str] = Field(default=None, max_length=255)
    description: Optional[str] = Field(default=None, max_length=2000)
    unit: Optional[str] = Field(default=None, max_length=32)
    status: Optional[str] = Field(default=None, max_length=32)
    qty: Optional[float] = Field(default=None, ge=0)
    unit_price: Optional[float] = Field(default=None, ge=0)
    currency: Optional[str] = Field(default=None, max_length=8)
    fx_regime: Optional[str] = Field(default=None, max_length=24)
    metadata: Optional[dict[str, Any]] = None


class OperationalItemAmendPayload(BaseModel):
    version: int = Field(..., ge=1)
    reason: str = Field(..., min_length=3, max_length=1000)
    name: Optional[str] = Field(default=None, max_length=255)
    name_ar: Optional[str] = Field(default=None, max_length=255)
    description: Optional[str] = Field(default=None, max_length=2000)
    unit: Optional[str] = Field(default=None, max_length=32)
    qty: Optional[float] = Field(default=None, ge=0)
    unit_price: Optional[float] = Field(default=None, ge=0)
    currency: Optional[str] = Field(default=None, max_length=8)
    fx_regime: Optional[str] = Field(default=None, max_length=24)
    status: Optional[str] = Field(default=None, max_length=32)
    accounting_period: Optional[str] = Field(default=None, max_length=7)
    require_dual_approval: bool = False
    supervisor_override_reason: Optional[str] = Field(default=None, max_length=500)


class AmendmentApprovalPayload(BaseModel):
    decision: str  # approve | reject
    supervisor_override_reason: Optional[str] = Field(default=None, max_length=500)


class OperationalItemSoftDeletePayload(BaseModel):
    version: int = Field(..., ge=1)
    reason: str = Field(..., min_length=3, max_length=500)


class OperationalItemRestorePayload(BaseModel):
    version: int = Field(..., ge=1)
    reason: Optional[str] = Field(default="Restored from archive", max_length=500)


class OperationalItemImportPayload(BaseModel):
    dry_run: bool = True
    rows: list[dict[str, Any]]


class AccountingPeriodReasonPayload(BaseModel):
    reason: str = Field(..., min_length=3, max_length=500)


def _require_any_authenticated_user(
    request: Request,
    master_db: DBAdapter = Depends(get_master_db),
) -> dict[str, Any]:
    if request.state.is_platform_root or request.state.tenant is None:
        return require_platform_operator(request, master_db)
    tenant, tenant_db = require_tenant_context(request)
    try:
        return authenticate_request_context(
            method=request.method,
            headers=request.headers,
            cookies=request.cookies,
            incoming_host=request.state.host,
            tenant=tenant,
            allowed_roles=set(ALL_PORTAL_ROLES),
            tenant_db=tenant_db,
        )
    except ServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail)


# --- FX Rates Engine ---

@app.get("/api/platform/fx-rates")
def platform_get_fx_rates(
    active_only: bool = Query(default=False),
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return dc_svc.list_platform_fx_rates(master_db, active_only=active_only)


@app.post("/api/platform/fx-rates", status_code=201)
def platform_upsert_fx_rate(
    payload: FxRateUpsertPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_platform_roles("owner", "billing_ops")),
    master_db: DBAdapter = Depends(get_master_db),
):
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope="platform",
        endpoint="POST:/api/platform/fx-rates",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: dc_svc.upsert_platform_fx_rate(
            master_db,
            actor=actor,
            payload=body,
            audit_writer=platform_svc.write_platform_audit_log,
            ip_address=_extract_client_ip(request),
        ),
    )


@app.get("/api/fx-rates/current")
def current_fx_rates(
    request: Request,
    _actor: dict[str, Any] = Depends(_require_any_authenticated_user),
    master_db: DBAdapter = Depends(get_master_db),
):
    return dc_svc.get_current_fx_rates(master_db, request.state.tenant_db)


# --- Tenant ERP Settings, Waybill-to-Invoice Reconciliation & Accounting Period Locks ---

@app.get("/api/permissions/matrix")
def permissions_matrix(
    _actor: dict[str, Any] = Depends(_require_any_authenticated_user),
):
    return {"roles": dc_svc.V9_PERMISSIONS_MATRIX}


@app.get("/api/workspace/settings")
def workspace_settings_readonly(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return dc_svc.get_tenant_erp_settings(tenant_db)


@app.get("/api/admin/erp-settings")
def admin_get_erp_settings(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return dc_svc.get_tenant_erp_settings(tenant_db)


@app.patch("/api/admin/erp-settings")
def admin_update_erp_settings(
    payload: TenantErpSettingsUpdatePayload,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return dc_svc.update_tenant_erp_settings(
        tenant_db, payload=payload.model_dump(exclude_unset=True)
    )


@app.get("/api/admin/reconciliation/waybill-vs-invoice")
def admin_waybill_invoice_reconciliation(
    request: Request,
    period_start: Optional[str] = Query(default=None),
    period_end: Optional[str] = Query(default=None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return dc_svc.get_waybill_invoice_reconciliation(
        tenant_db, period_start=period_start, period_end=period_end
    )


@app.get("/api/admin/accounting-periods")
def admin_list_accounting_periods(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return {"periods": dc_svc.list_accounting_periods(tenant_db)}


@app.post("/api/admin/accounting-periods/{period_yyyy_mm}/close")
def admin_close_accounting_period(
    period_yyyy_mm: str,
    payload: AccountingPeriodReasonPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return dc_svc.close_accounting_period(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        period_yyyy_mm=period_yyyy_mm,
        reason=payload.reason,
    )


@app.post("/api/platform/tenants/{slug}/accounting-periods/{period_yyyy_mm}/reopen")
def platform_reopen_tenant_period(
    slug: str,
    period_yyyy_mm: str,
    payload: AccountingPeriodReasonPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_platform_roles("owner", "billing_ops")),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.reopen_tenant_accounting_period(
        master_db,
        tenant_manager,
        actor=actor,
        slug=slug,
        period_yyyy_mm=period_yyyy_mm,
        reason=payload.reason,
        ip_address=_extract_client_ip(request),
    )


# --- Unified Item / Name / Qty Data Control API ---

@app.get("/api/data-control/items")
def data_control_list_items(
    request: Request,
    q: Optional[str] = Query(default=None),
    item_type: Optional[str] = Query(default=None),
    status: Optional[str] = Query(default=None),
    include_deleted: bool = Query(default=False),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=100, ge=1, le=500),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return dc_svc.list_operational_items(
        tenant_db,
        q=q,
        item_type=item_type,
        status=status,
        include_deleted=include_deleted,
        page=page,
        page_size=page_size,
    )


@app.get("/api/data-control/items/export")
def data_control_export_items(
    request: Request,
    item_type: Optional[str] = Query(default=None),
    include_deleted: bool = Query(default=False),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    csv_body = dc_svc.export_operational_items_csv(
        tenant_db, item_type=item_type, include_deleted=include_deleted
    )
    return Response(
        content=csv_body,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="wts_operational_items.csv"'},
    )


@app.post("/api/data-control/items/import")
def data_control_import_items(
    payload: OperationalItemImportPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    if payload.dry_run:
        return dc_svc.import_operational_items(
            tenant_db,
            master_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            rows=payload.rows,
            dry_run=True,
        )
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/data-control/items/import",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: dc_svc.import_operational_items(
            tenant_db,
            master_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            rows=payload.rows,
            dry_run=False,
        ),
    )


@app.post("/api/data-control/items", status_code=201)
def data_control_create_item(
    payload: OperationalItemCreatePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/data-control/items",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: dc_svc.create_operational_item(
            tenant_db,
            master_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            payload=body,
        ),
    )


@app.patch("/api/data-control/items/{item_id}")
def data_control_patch_item(
    item_id: str,
    payload: OperationalItemPatchPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return dc_svc.patch_operational_item(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        item_id=item_id,
        payload=payload.model_dump(exclude_none=True),
    )


@app.post("/api/data-control/items/{item_id}/amend")
def data_control_amend_item(
    item_id: str,
    payload: OperationalItemAmendPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump(exclude_none=True)
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/data-control/items/{item_id}/amend",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: dc_svc.amend_operational_item(
            tenant_db,
            master_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            item_id=item_id,
            payload=body,
        ),
    )


@app.post("/api/data-control/amendments/{amendment_id}/approve")
def data_control_decide_amendment(
    amendment_id: str,
    payload: AmendmentApprovalPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump(exclude_none=True)
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/data-control/amendments/{amendment_id}/approve",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: dc_svc.decide_pending_amendment(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            amendment_id=amendment_id,
            decision=payload.decision,
            supervisor_override_reason=payload.supervisor_override_reason,
        ),
    )


@app.post("/api/data-control/items/{item_id}/soft-delete")
def data_control_soft_delete_item(
    item_id: str,
    payload: OperationalItemSoftDeletePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/data-control/items/{item_id}/soft-delete",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: dc_svc.soft_delete_operational_item(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            item_id=item_id,
            version=payload.version,
            reason=payload.reason,
        ),
    )


@app.post("/api/data-control/items/{item_id}/restore")
def data_control_restore_item(
    item_id: str,
    payload: OperationalItemRestorePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/data-control/items/{item_id}/restore",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: dc_svc.restore_operational_item(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            item_id=item_id,
            version=payload.version,
            reason=payload.reason,
        ),
    )


@app.get("/api/data-control/items/{item_id}/history")
def data_control_item_history(
    item_id: str,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return dc_svc.get_operational_item_history(tenant_db, item_id)


# --- Super Admin Read-Only Audited Cross-Tenant Catalog Inspector ---

@app.get("/api/platform/tenants/{slug}/catalog")
def platform_inspect_tenant_catalog(
    slug: str,
    request: Request,
    item_type: Optional[str] = Query(default=None),
    include_deleted: bool = Query(default=False),
    actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return platform_svc.inspect_tenant_catalog_readonly(
        master_db,
        tenant_manager,
        actor=actor,
        slug=slug,
        item_type=item_type,
        include_deleted=include_deleted,
        ip_address=_extract_client_ip(request),
    )


# --- Safe Payment Receipt Uploads & Branded Print-Ready HTML Receipts ---

@app.post("/api/payments/receipts/upload", status_code=201)
async def upload_payment_receipt(
    request: Request,
    file: UploadFile = File(...),
    _actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, _ = require_tenant_context(request)
    content = await file.read(dc_svc.MAX_RECEIPT_BYTES + 1)
    return dc_svc.save_receipt_attachment(
        tenant_slug=str(tenant["slug"]),
        filename=file.filename or "receipt",
        content_type=file.content_type or "",
        content=content,
    )


@app.get("/api/payments/{payment_id}/receipt", response_class=HTMLResponse)
def tenant_invoice_payment_receipt(
    payment_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES, *CLIENT_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    pay = tenant_db.fetch_one("SELECT * FROM invoice_payments WHERE id = :id", {"id": payment_id})
    if not pay:
        raise HTTPException(status_code=404, detail="Payment not found.")
    canonical_role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    inv_table = "client_invoices" if pay["invoice_type"] == "client" else "subcontractor_invoices"
    if canonical_role != "vendor_admin":
        if pay["invoice_type"] != "client":
            raise HTTPException(
                status_code=403,
                detail="Forbidden: client users cannot access subcontractor payment receipts.",
            )
        inv = tenant_db.fetch_one(
            "SELECT invoice_no, client_id FROM client_invoices WHERE id = :id",
            {"id": str(pay["invoice_id"])},
        )
        if not inv:
            raise HTTPException(status_code=404, detail="Linked invoice not found.")
        bound_client = str(actor.get("client_id") or "").strip()
        if bound_client and str(inv.get("client_id") or "") != bound_client:
            raise HTTPException(status_code=403, detail="Cross-client payment receipt access is forbidden.")
    else:
        inv = tenant_db.fetch_one(f"SELECT invoice_no FROM {inv_table} WHERE id = :id", {"id": str(pay["invoice_id"])})
    branding = tenant_db.fetch_one("SELECT display_name, primary_color FROM tenant_branding WHERE id = 1") or {}
    counterparty = f"Invoice {inv['invoice_no']}" if inv else f"{pay['invoice_type']} invoice"
    receipt_ref = str(pay.get("receipt_ref") or f"IRCP-{str(pay['id'])[:8].upper()}")
    html_body = dc_svc.render_payment_receipt_html(
        org_name=str(branding.get("display_name") or tenant.get("org_name") or "WTS ERP"),
        brand_primary=str(branding.get("primary_color") or tenant.get("brand_primary") or "#1B54B2"),
        receipt_title="Verified Invoice Payment Receipt",
        receipt_ref=receipt_ref,
        payment=pay,
        counterparty=counterparty,
    )
    return HTMLResponse(content=html_body)


@app.get("/api/billing/payments/{payment_id}/receipt", response_class=HTMLResponse)
def tenant_platform_payment_receipt(
    payment_id: str,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, _ = require_tenant_context(request)
    pay = master_db.fetch_one(
        "SELECT id FROM platform_payments WHERE id = :pid AND tenant_id = :tid",
        {"pid": payment_id, "tid": str(tenant["id"])},
    )
    if not pay:
        raise HTTPException(status_code=404, detail="Subscription payment receipt not found.")
    return HTMLResponse(content=platform_svc.get_platform_payment_receipt_html(master_db, payment_id))


@app.get("/api/platform/payments/{payment_id}/receipt", response_class=HTMLResponse)
def platform_admin_payment_receipt(
    payment_id: str,
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return HTMLResponse(content=platform_svc.get_platform_payment_receipt_html(master_db, payment_id))


# ============================================================================
# Native Workbook Modules: WHO Budget Ledger (v9_2) & WAC Subcontractor (v1)
# ============================================================================


class V9BudgetLinePayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    client_id: Optional[str] = None
    contract_id: Optional[str] = None
    facility_id: Optional[int] = None
    facility_name: Optional[str] = None
    lta_rate_id: Optional[int] = None
    hub_destination: Optional[str] = None
    monthly_liters: Optional[int] = None
    duration_months: Optional[int] = None
    km_asphalt: Optional[float] = None
    km_non_asphalt: Optional[float] = None
    km_pumpy: Optional[float] = None
    remarks: Optional[str] = None


class V1SubcontractorContractPayload(BaseModel):
    subcontractor_id: Optional[str] = None
    subcontractor_name: str
    contract_ref: Optional[str] = None
    governorate_area: Optional[str] = None
    currency: str = "USD"
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    status: str = "active"
    notes: Optional[str] = None


class V1SubcontractorRateLinePayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    subcontractor_contract_id: Optional[str] = None
    subcontractor_id: Optional[str] = None
    facility_id: Optional[int] = None
    facility_name: Optional[str] = None
    governorate_area: Optional[str] = None
    assigned_monthly_liters: Optional[int] = None
    duration_months: Optional[int] = 12
    water_rate_usd_m3: Optional[float] = 0.0
    asphalt_rate_usd_km: Optional[float] = 0.0
    non_asphalt_rate_usd_km: Optional[float] = 0.0
    pumpy_rate_usd_km: Optional[float] = 0.0
    km_asphalt: Optional[float] = 0.0
    km_non_asphalt: Optional[float] = 0.0
    km_pumpy: Optional[float] = 0.0


class V1WaybillTripPayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    delivery_date: str
    waybill_dn_no: str
    facility_id: int
    facility_name: Optional[str] = None
    subcontractor_id: Optional[str] = None
    truck_plate: Optional[str] = ""
    driver_name_phone: Optional[str] = ""
    qty_delivered_liters: int
    frc_chlorine_mg_l: Optional[float] = None
    tanker_clean: Optional[bool] = True
    receiver_sign_status: Optional[str] = "Pending"
    remarks: Optional[str] = None


class V1WaybillSignPayload(BaseModel):
    decision: str = "Signed"
    remarks: Optional[str] = None


class V1WaybillSourceConfirmPayload(BaseModel):
    source_confirmed_liters: int
    source_frc_mg_l: Optional[float] = None
    remarks: Optional[str] = None


@app.get("/api/workbooks/templates/registry")
def workbook_canonical_template_registry(
    _actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    return wb_svc.get_canonical_template_registry()


@app.get("/api/workbooks/v9/lta-rates")
def workbook_v9_lta_rates(
    request: Request,
    include_deleted: bool = Query(False),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.list_locked_lta_rates(tenant_db, actor, include_deleted=include_deleted)


@app.put("/api/workbooks/v9/lta-rates/{rate_id}")
@app.patch("/api/workbooks/v9/lta-rates/{rate_id}")
def workbook_v9_lta_rates_update(
    rate_id: int,
    payload: dict[str, Any],
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.update_lta_rate(tenant_db, actor=actor, rate_id=rate_id, payload=payload)


@app.delete("/api/workbooks/v9/lta-rates/{rate_id}")
def workbook_v9_lta_rates_delete(
    rate_id: int,
    request: Request,
    reason: str = Query(default=""),
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.delete_lta_rate(tenant_db, actor=actor, rate_id=rate_id, reason=reason)


@app.get("/api/workbooks/v9/executive-dashboard")
def workbook_v9_executive_dashboard(
    request: Request,
    client_id: Optional[str] = Query(default=None),
    contract_id: Optional[str] = Query(default=None),
    subcontractor_id: Optional[str] = Query(default=None),
    year: Optional[int] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.get_v9_executive_dashboard(
        tenant_db,
        actor,
        client_id=client_id,
        contract_id=contract_id,
        subcontractor_id=subcontractor_id,
        year=year,
    )


@app.get("/api/workbooks/v9/budget-lines")
def workbook_v9_list_budget_lines(
    request: Request,
    client_id: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.list_v9_budget_lines(tenant_db, actor, client_id=client_id)


@app.post("/api/workbooks/v9/budget-lines", status_code=201)
def workbook_v9_create_budget_line(
    payload: V9BudgetLinePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump(exclude_none=True)
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbooks/v9/budget-lines",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: wb_svc.create_v9_budget_line(tenant_db, actor, body),
    )


@app.put("/api/workbooks/v9/budget-lines/{line_id}")
def workbook_v9_update_budget_line(
    line_id: int,
    payload: V9BudgetLinePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.update_v9_budget_line(tenant_db, actor, line_id, payload.model_dump(exclude_none=True))


@app.get("/api/workbooks/v9/periodic-reports")
def workbook_v9_periodic_reports(
    request: Request,
    year: int = Query(default=2026),
    client_id: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.build_periodic_report_rollup(
        tenant_db, actor, workbook="v9", year=year, client_id=client_id
    )


@app.get("/api/workbooks/v1/contracts")
def workbook_v1_list_contracts(
    request: Request,
    subcontractor_id: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.list_v1_contracts(tenant_db, actor, subcontractor_id=subcontractor_id)


@app.post("/api/workbooks/v1/contracts", status_code=201)
def workbook_v1_create_contract(
    payload: V1SubcontractorContractPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump(exclude_none=True)
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbooks/v1/contracts",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: wb_svc.create_v1_contract(tenant_db, actor, body),
    )


@app.get("/api/workbooks/v1/rate-lines")
def workbook_v1_list_rate_lines(
    request: Request,
    subcontractor_id: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.list_v1_rate_lines(tenant_db, actor, subcontractor_id=subcontractor_id)


@app.post("/api/workbooks/v1/rate-lines", status_code=201)
def workbook_v1_create_rate_line(
    payload: V1SubcontractorRateLinePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump(exclude_none=True)
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbooks/v1/rate-lines",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: wb_svc.upsert_v1_rate_line(tenant_db, actor, body),
    )


@app.put("/api/workbooks/v1/rate-lines/{line_id}")
def workbook_v1_update_rate_line(
    line_id: int,
    payload: V1SubcontractorRateLinePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.upsert_v1_rate_line(
        tenant_db, actor, payload.model_dump(exclude_none=True), line_id=line_id
    )


@app.get("/api/workbooks/v1/waybills")
def workbook_v1_list_waybills(
    request: Request,
    facility_id: Optional[int] = Query(default=None),
    subcontractor_id: Optional[str] = Query(default=None),
    year: Optional[int] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.list_waybill_trip_logs(
        tenant_db, actor, facility_id=facility_id, subcontractor_id=subcontractor_id, year=year
    )


@app.post("/api/workbooks/v1/waybills", status_code=201)
def workbook_v1_create_waybill(
    payload: V1WaybillTripPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump(exclude_none=True)
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbooks/v1/waybills",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: wb_svc.create_waybill_trip_log(tenant_db, actor, body),
    )


@app.post("/api/workbooks/v1/waybills/{waybill_id}/sign")
def workbook_v1_sign_waybill(
    waybill_id: int,
    payload: V1WaybillSignPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.sign_waybill_receipt(
        tenant_db, actor, waybill_id, decision=payload.decision, remarks=payload.remarks
    )


@app.post("/api/workbooks/v1/waybills/{waybill_id}/source-confirm")
def workbook_v1_source_confirm_waybill(
    waybill_id: int,
    payload: V1WaybillSourceConfirmPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.confirm_waybill_source_fill(
        tenant_db,
        actor,
        waybill_id,
        source_confirmed_liters=payload.source_confirmed_liters,
        source_frc_mg_l=payload.source_frc_mg_l,
        remarks=payload.remarks,
    )


@app.get("/api/workbooks/v1/periodic-reports")
def workbook_v1_periodic_reports(
    request: Request,
    year: int = Query(default=2026),
    subcontractor_id: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.build_periodic_report_rollup(
        tenant_db, actor, workbook="v1", year=year, subcontractor_id=subcontractor_id
    )


# --- ONE Canonical Workbook Preview / Import / Export Pipeline ---


@app.post("/api/workbook/preview")
@app.post("/api/excel/workbook/preview")
async def excel_multisheet_preview(
    request: Request,
    file: UploadFile = File(...),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    return excel_svc.preview_multisheet_workbook(
        tenant_db, tenant, actor=actor, content=content, filename=file.filename or "upload.xlsx"
    )


@app.post("/api/workbook/import")
@app.post("/api/excel/workbook/import")
async def excel_multisheet_import(
    request: Request,
    response: Response,
    file: UploadFile = File(...),
    selected_sheets: Optional[str] = Query(default=None),
    client_id: Optional[str] = Query(default=None),
    subcontractor_id: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    sheet_list = [s.strip() for s in selected_sheets.split(",") if s.strip()] if selected_sheets else None
    idem_payload = {
        "filename": file.filename or "upload.xlsx",
        "size": len(content),
        "selected_sheets": sheet_list,
        "client_id": client_id,
        "subcontractor_id": subcontractor_id,
    }
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbook/import",
        payload=idem_payload,
        status_code=200,
        master_db=master_db,
        handler=lambda: excel_svc.import_multisheet_workbook(
            tenant_db,
            tenant,
            actor=actor,
            content=content,
            filename=file.filename or "upload.xlsx",
            selected_sheets=sheet_list,
            client_id=client_id,
            subcontractor_id=subcontractor_id,
        ),
    )


@app.get("/api/workbook/export")
def canonical_workbook_export(
    request: Request,
    scope: str = Query(default="client"),
    year: int = Query(default=2026, ge=2020, le=2100),
    client_id: Optional[str] = Query(default=None),
    subcontractor_id: Optional[str] = Query(default=None),
    include_extended: bool = Query(default=True),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = excel_svc.export_canonical_workbook(
        tenant_db,
        tenant,
        actor=actor,
        scope=scope,
        year=year,
        client_id=client_id,
        subcontractor_id=subcontractor_id,
        include_extended=include_extended,
    )
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/workbook/universal-preview")
async def universal_workbook_preview_endpoint(
    request: Request,
    file: UploadFile = File(...),
    column_overrides: Optional[str] = Query(default=None),
    sheet_overrides: Optional[str] = Query(default=None),
    unlock_reference_rates: bool = Query(default=True),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    ovr = json.loads(column_overrides) if column_overrides else None
    sh_ovr = json.loads(sheet_overrides) if sheet_overrides else None
    return uni_wb.universal_preview_file(
        tenant_db,
        tenant,
        actor=actor,
        content=content,
        filename=file.filename or "upload.xlsx",
        column_overrides=ovr,
        sheet_overrides=sh_ovr,
        unlock_reference_rates=unlock_reference_rates,
    )


@app.post("/api/workbook/universal-import")
async def universal_workbook_import_endpoint(
    request: Request,
    response: Response,
    file: UploadFile = File(...),
    selected_sheets: Optional[str] = Query(default=None),
    column_overrides: Optional[str] = Query(default=None),
    sheet_overrides: Optional[str] = Query(default=None),
    client_id: Optional[str] = Query(default=None),
    subcontractor_id: Optional[str] = Query(default=None),
    import_mode: str = Query(default="merge_update"),
    unlock_reference_rates: bool = Query(default=True),
    default_subcontractor_name: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    sheet_list = [s.strip() for s in selected_sheets.split(",") if s.strip()] if selected_sheets else None
    ovr = json.loads(column_overrides) if column_overrides else None
    sh_ovr = json.loads(sheet_overrides) if sheet_overrides else None
    idem_payload = {
        "filename": file.filename or "upload.xlsx",
        "size": len(content),
        "selected_sheets": sheet_list,
        "sheet_overrides": sh_ovr,
        "client_id": client_id,
        "subcontractor_id": subcontractor_id,
        "import_mode": import_mode,
        "unlock_reference_rates": unlock_reference_rates,
        "default_subcontractor_name": default_subcontractor_name,
    }
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbook/universal-import",
        payload=idem_payload,
        status_code=200,
        master_db=master_db,
        handler=lambda: uni_wb.universal_import_file(
            tenant_db,
            tenant,
            actor=actor,
            content=content,
            filename=file.filename or "upload.xlsx",
            selected_sheets=sheet_list,
            column_overrides=ovr,
            sheet_overrides=sh_ovr,
            client_id=client_id,
            subcontractor_id=subcontractor_id,
            import_mode=import_mode,
            unlock_reference_rates=unlock_reference_rates,
            default_subcontractor_name=default_subcontractor_name,
        ),
    )


class CleanSheetPayload(BaseModel):
    sheet_key: str
    reason: str = ""


@app.get("/api/workbook/clean-sheet/preview")
def workbook_clean_sheet_preview_endpoint(
    request: Request,
    sheet_key: str = Query(...),
    actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
):
    tenant, tenant_db = require_tenant_context(request)
    return wb_svc.preview_clean_workbook_sheet(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        sheet_key=sheet_key,
        include_ui_rows=True,
    )


@app.post("/api/workbook/clean-sheet")
def workbook_clean_sheet_endpoint(
    payload: CleanSheetPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbook/clean-sheet",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: wb_svc.clean_workbook_sheet(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            sheet_key=payload.sheet_key,
            reason=payload.reason,
            create_snapshot=True,
            include_ui_rows=True,
        ),
    )


@app.get("/api/workbook/snapshots")
def workbook_list_snapshots_endpoint(
    request: Request,
    limit: int = Query(default=25, ge=1, le=100),
    actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
):
    tenant, tenant_db = require_tenant_context(request)
    return {
        "snapshots": wb_svc.list_workbook_snapshots(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            limit=limit,
        )
    }


@app.post("/api/workbook/snapshots/{snapshot_id}/restore")
def workbook_restore_snapshot_endpoint(
    snapshot_id: str,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/workbook/snapshots/{snapshot_id}/restore",
        payload={"snapshot_id": snapshot_id},
        status_code=200,
        master_db=master_db,
        handler=lambda: wb_svc.restore_workbook_snapshot(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            snapshot_id=snapshot_id,
        ),
    )


@app.get("/api/workbook/locks")
def workbook_list_locks_endpoint(
    request: Request,
    sheet_key: Optional[str] = Query(default=None),
    _actor: dict[str, Any] = Depends(
        require_roles("vendor_admin", "client_portal", "subcontractor_portal", "water_source_portal", "beneficiary_portal")
    ),
):
    _tenant, tenant_db = require_tenant_context(request)
    return {"locks": wb_svc.list_workbook_locks(tenant_db, sheet_key=sheet_key)}


@app.post("/api/workbook/locks")
def workbook_create_locks_endpoint(
    request: Request,
    response: Response,
    payload: dict[str, Any] = Body(...),
    actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    raw_locks = payload.get("locks")
    if raw_locks is None and payload.get("sheet_key"):
        raw_locks = [payload]
    if not isinstance(raw_locks, list):
        raise ServiceError(400, "Payload must include a 'locks' list.")
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbook/locks",
        payload=payload,
        status_code=200,
        master_db=master_db,
        handler=lambda: wb_svc.create_workbook_locks(tenant_db, actor, raw_locks),
    )


@app.delete("/api/workbook/locks")
def workbook_delete_locks_endpoint(
    request: Request,
    response: Response,
    payload: dict[str, Any] = Body(...),
    actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    lock_ids = payload.get("lock_ids")
    raw_locks = payload.get("locks")
    if raw_locks is None and not lock_ids and payload.get("sheet_key"):
        raw_locks = [payload]
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="DELETE:/api/workbook/locks",
        payload=payload,
        status_code=200,
        master_db=master_db,
        handler=lambda: wb_svc.delete_workbook_locks(
            tenant_db,
            actor,
            lock_ids=[str(x) for x in lock_ids] if isinstance(lock_ids, list) else None,
            locks=raw_locks if isinstance(raw_locks, list) else None,
        ),
    )


@app.get("/api/workbook/health-audit")
def workbook_health_audit_endpoint(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
):
    tenant, tenant_db = require_tenant_context(request)
    return wb_svc.get_workbook_health_audit(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
    )


@app.post("/api/workbook/health-audit/deduplicate")
def workbook_health_audit_deduplicate_endpoint(
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbook/health-audit/deduplicate",
        payload={"action": "deduplicate"},
        status_code=200,
        master_db=master_db,
        handler=lambda: wb_svc.deduplicate_pending_cells(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
        ),
    )


@app.get("/api/forms/{form_code}/data")
def operational_form_data_endpoint(
    form_code: str,
    request: Request,
    lang: str = Query(default="en"),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return uni_wb.extract_operational_form_data(
        tenant_db,
        tenant,
        actor=actor,
        form_code=form_code,
        lang=lang,
    )


@app.get("/api/forms/{form_code}/export-pdf")
def operational_form_export_pdf_endpoint(
    form_code: str,
    request: Request,
    lang: str = Query(default="en"),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = uni_wb.export_operational_form_pdf(
        tenant_db,
        tenant,
        actor=actor,
        form_code=form_code,
        lang=lang,
    )
    return Response(
        content=data,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/forms/{form_code}/export-csv")
def operational_form_export_csv_endpoint(
    form_code: str,
    request: Request,
    lang: str = Query(default="en"),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = uni_wb.export_operational_form_csv(
        tenant_db,
        tenant,
        actor=actor,
        form_code=form_code,
        lang=lang,
    )
    return Response(
        content=data,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/workbook/export-csv")
def canonical_workbook_export_csv(
    request: Request,
    sheet: str = Query(default="budget_breakdown"),
    year: int = Query(default=2026, ge=2020, le=2100),
    client_id: Optional[str] = Query(default=None),
    subcontractor_id: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = uni_wb.export_sheet_csv(
        tenant_db,
        tenant,
        actor=actor,
        sheet=sheet,
        year=year,
        client_id=client_id,
        subcontractor_id=subcontractor_id,
    )
    return Response(
        content=data,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/workbook/export-pdf")
def canonical_workbook_export_pdf(
    request: Request,
    sheet: str = Query(default="executive_dashboard"),
    lang: str = Query(default="en"),
    year: int = Query(default=2026, ge=2020, le=2100),
    client_id: Optional[str] = Query(default=None),
    subcontractor_id: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = uni_wb.export_sheet_pdf(
        tenant_db,
        tenant,
        actor=actor,
        sheet=sheet,
        lang=lang,
        year=year,
        client_id=client_id,
        subcontractor_id=subcontractor_id,
    )
    return Response(
        content=data,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


class CustomColumnCreatePayload(BaseModel):
    sheet_key: str
    label: str
    column_key: Optional[str] = None
    data_type: str = "text"


class CustomColumnUpdatePayload(BaseModel):
    label: Optional[str] = None
    visible: Optional[bool] = None


class RowCustomFieldsPayload(BaseModel):
    values: dict[str, Any] = Field(default_factory=dict)


@app.get("/api/workbook/custom-columns")
def workbook_list_custom_columns(
    request: Request,
    sheet_key: Optional[str] = Query(default=None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return {"columns": wb_svc.list_custom_columns(tenant_db, actor, sheet_key=sheet_key)}


@app.post("/api/workbook/custom-columns", status_code=201)
def workbook_create_custom_column(
    payload: CustomColumnCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.create_custom_column(tenant_db, actor, payload.model_dump())


@app.patch("/api/workbook/custom-columns/{col_id}")
def workbook_update_custom_column(
    col_id: str,
    payload: CustomColumnUpdatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    body = {k: v for k, v in payload.model_dump().items() if v is not None}
    return wb_svc.update_custom_column(tenant_db, actor, col_id, body)


@app.delete("/api/workbook/custom-columns/{col_id}")
def workbook_delete_custom_column(
    col_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.delete_custom_column(tenant_db, actor, col_id)


@app.patch("/api/workbook/rows/{sheet_key}/{row_id}/custom-fields")
def workbook_update_row_custom_fields(
    sheet_key: str,
    row_id: str,
    payload: RowCustomFieldsPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.update_row_custom_fields(
        tenant_db,
        actor,
        sheet_key=sheet_key,
        row_id=row_id,
        values=payload.values,
    )


@app.post("/api/workbook/rows/{sheet_key}/duplicate/{row_id}", status_code=201)
def workbook_duplicate_row_endpoint(
    sheet_key: str,
    row_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wb_svc.duplicate_workbook_row(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        sheet_key=sheet_key,
        row_id=row_id,
    )


# --- Row-Level Audited Amend, Soft-Delete, Restore & History Endpoints ---


class WorkbookEntityAmendPayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    reason: str
    expected_version: Optional[int] = None
    authorized_period_override: bool = False
    patch: dict[str, Any] = Field(default_factory=dict)


class PeriodLockReasonPayload(BaseModel):
    reason: Optional[str] = Field(default=None, max_length=500)


class WorkbookEntitySoftDeletePayload(BaseModel):
    reason: Optional[str] = ""


@app.post("/api/workbooks/entities/{entity_type}/{entity_id}/amend")
def workbook_entity_amend(
    entity_type: str,
    entity_id: int,
    payload: WorkbookEntityAmendPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/workbooks/entities/{entity_type}/{entity_id}/amend",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: wb_svc.amend_workbook_entity(
            tenant_db,
            actor,
            entity_type=entity_type,
            entity_id=entity_id,
            patch=payload.patch,
            reason=payload.reason,
            expected_version=payload.expected_version,
            authorized_period_override=payload.authorized_period_override,
        ),
    )


class WorkbookBatchSavePayload(BaseModel):
    unlock_reference_rates: bool = False
    lta_rate_updates: list[dict[str, Any]] = Field(default_factory=list)
    budget_updates: list[dict[str, Any]] = Field(default_factory=list)
    rate_updates: list[dict[str, Any]] = Field(default_factory=list)
    delivery_updates: list[dict[str, Any]] = Field(default_factory=list)
    waybill_updates: list[dict[str, Any]] = Field(default_factory=list)
    beneficiary_updates: list[dict[str, Any]] = Field(default_factory=list)
    water_source_updates: list[dict[str, Any]] = Field(default_factory=list)
    custom_field_updates: list[dict[str, Any]] = Field(default_factory=list)
    soft_deletes: list[dict[str, Any]] = Field(default_factory=list)
    restores: list[dict[str, Any]] = Field(default_factory=list)


@app.post("/api/workbook/batch-save")
def workbook_batch_save_endpoint(
    payload: WorkbookBatchSavePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/workbook/batch-save",
        payload=body,
        status_code=200,
        master_db=master_db,
        handler=lambda: wb_svc.batch_save_workbook_changes(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor=actor,
            payload=body,
        ),
    )


@app.post("/api/workbooks/entities/{entity_type}/{entity_id}/soft-delete")
def workbook_entity_soft_delete(
    entity_type: str,
    entity_id: str,
    payload: WorkbookEntitySoftDeletePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.soft_delete_workbook_entity(
        tenant_db,
        actor,
        entity_type=entity_type,
        entity_id=entity_id,
        reason=payload.reason or "",
    )


@app.post("/api/workbooks/entities/{entity_type}/{entity_id}/restore")
def workbook_entity_restore(
    entity_type: str,
    entity_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.restore_workbook_entity(
        tenant_db,
        actor,
        entity_type=entity_type,
        entity_id=entity_id,
    )


@app.get("/api/workbooks/entities/{entity_type}/{entity_id}/history")
def workbook_entity_history(
    entity_type: str,
    entity_id: int,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.get_workbook_entity_history(
        tenant_db,
        actor,
        entity_type=entity_type,
        entity_id=entity_id,
    )


@app.get("/api/workbooks/reconciliation/cross-sheet")
def workbook_cross_sheet_reconciliation(
    request: Request,
    year: Optional[int] = Query(None, ge=2020, le=2040),
    period: Optional[str] = Query(None, pattern=r"^\d{4}-\d{2}$"),
    tolerance_liters: int = Query(0, ge=0),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return wb_svc.get_cross_sheet_reconciliation(
        tenant_db,
        actor,
        year=year,
        period_yyyy_mm=period,
        tolerance_liters=tolerance_liters,
    )


@app.get("/api/workbooks/period-locks")
def workbook_list_period_locks(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return {"periods": dc_svc.list_accounting_periods(tenant_db)}


@app.post("/api/workbooks/period-locks/{period_yyyy_mm}/close")
def workbook_close_period_lock(
    period_yyyy_mm: str,
    request: Request,
    payload: Optional[PeriodLockReasonPayload] = None,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return dc_svc.close_accounting_period(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        period_yyyy_mm=period_yyyy_mm,
        reason=payload.reason if payload else None,
    )


@app.post("/api/workbooks/period-locks/{period_yyyy_mm}/reopen")
def workbook_reopen_period_lock(
    period_yyyy_mm: str,
    request: Request,
    payload: Optional[PeriodLockReasonPayload] = None,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    """Closed accounting periods may ONLY be reopened by an authorized Platform Super Admin."""
    raise HTTPException(
        status_code=403,
        detail=(
            "Forbidden: Only an authorized Platform Super Admin can reopen a closed accounting period "
            "via POST /api/platform/tenants/{slug}/accounting-periods/{period_yyyy_mm}/reopen."
        ),
    )


# ---------------------------------------------------------------------------
# Party-Scoped Evidence & Document Vault API
# ---------------------------------------------------------------------------


class DocumentVerifyPayload(BaseModel):
    status: str = Field(..., min_length=6, max_length=24)
    rejection_reason: Optional[str] = Field(None, max_length=500)


class DocumentSoftDeletePayload(BaseModel):
    reason: Optional[str] = Field("", max_length=500)
    admin_override: bool = False


@app.post("/api/documents/upload", status_code=201)
async def documents_upload(
    request: Request,
    response: Response,
    entity_type: str = Form(...),
    entity_id: str = Form(...),
    doc_type: str = Form(...),
    title: str = Form(""),
    owner_client_id: Optional[str] = Form(None),
    owner_subcontractor_id: Optional[str] = Form(None),
    owner_source_id: Optional[str] = Form(None),
    owner_beneficiary_id: Optional[str] = Form(None),
    file: UploadFile = File(...),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    content = await file.read()
    tenant_slug = str(tenant.get("slug") or "default")
    fingerprint_payload = {
        "entity_type": entity_type,
        "entity_id": entity_id,
        "doc_type": doc_type,
        "title": title,
        "file_name": file.filename or "document",
        "size": len(content),
    }
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/documents/upload",
        payload=fingerprint_payload,
        status_code=201,
        master_db=master_db,
        handler=lambda: doc_svc.upload_document(
            tenant_db,
            actor,
            tenant_slug=tenant_slug,
            entity_type=entity_type,
            entity_id=entity_id,
            doc_type=doc_type,
            title=title,
            file_name=file.filename or "document",
            mime_type=file.content_type or "application/octet-stream",
            content=content,
            owner_client_id=owner_client_id,
            owner_subcontractor_id=owner_subcontractor_id,
            owner_source_id=owner_source_id,
            owner_beneficiary_id=owner_beneficiary_id,
        ),
    )


@app.get("/api/documents")
def documents_list(
    request: Request,
    entity_type: Optional[str] = Query(None),
    entity_id: Optional[str] = Query(None),
    doc_type: Optional[str] = Query(None),
    verification_status: Optional[str] = Query(None),
    include_deleted: bool = Query(False),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return doc_svc.list_documents(
        tenant_db,
        actor,
        entity_type=entity_type,
        entity_id=entity_id,
        doc_type=doc_type,
        verification_status=verification_status,
        include_deleted=include_deleted,
    )


@app.get("/api/documents/bundle")
def documents_bundle(
    request: Request,
    entity_type: Optional[str] = Query(None),
    entity_id: Optional[str] = Query(None),
    doc_type: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    tenant_slug = str(tenant.get("slug") or "default")
    zip_bytes, _manifest = doc_svc.build_documents_bundle_zip(
        tenant_db,
        actor,
        tenant_slug=tenant_slug,
        entity_type=entity_type,
        entity_id=entity_id,
        doc_type=doc_type,
    )
    bundle_name = f"{tenant_slug}-evidence-bundle.zip"
    return Response(
        content=zip_bytes,
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{bundle_name}"',
            "X-Content-Type-Options": "nosniff",
        },
    )


@app.get("/api/documents/{doc_id}/history")
def documents_audit_history(
    doc_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return doc_svc.get_document_audit_history(
        tenant_db,
        actor,
        doc_id=doc_id,
    )


@app.get("/api/documents/{doc_id}/download")
def documents_download(
    doc_id: str,
    request: Request,
    inline: bool = Query(False),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    tenant_slug = str(tenant.get("slug") or "default")
    data, meta = doc_svc.download_document(
        tenant_db,
        actor,
        tenant_slug=tenant_slug,
        doc_id=doc_id,
    )
    disp = "inline" if inline else "attachment"
    return Response(
        content=data,
        media_type=meta["mime_type"],
        headers={
            "Content-Disposition": f'{disp}; filename="{meta["file_name"]}"',
            "X-Content-Type-Options": "nosniff",
        },
    )


@app.post("/api/documents/{doc_id}/verify")
def documents_verify(
    doc_id: str,
    payload: DocumentVerifyPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/documents/{doc_id}/verify",
        payload=payload.model_dump(),
        status_code=200,
        master_db=master_db,
        handler=lambda: doc_svc.verify_document(
            tenant_db,
            actor,
            doc_id=doc_id,
            status=payload.status,
            rejection_reason=payload.rejection_reason,
        ),
    )


@app.post("/api/documents/{doc_id}/replace", status_code=201)
async def documents_replace(
    doc_id: str,
    request: Request,
    response: Response,
    reason: str = Form(...),
    title: Optional[str] = Form(None),
    file: UploadFile = File(...),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    content = await file.read()
    tenant_slug = str(tenant.get("slug") or "default")
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/documents/{doc_id}/replace",
        payload={"doc_id": doc_id, "reason": reason, "title": title, "file_name": file.filename, "size": len(content)},
        status_code=201,
        master_db=master_db,
        handler=lambda: doc_svc.replace_document(
            tenant_db,
            actor,
            tenant_slug=tenant_slug,
            doc_id=doc_id,
            reason=reason,
            title=title,
            file_name=file.filename or "replacement",
            mime_type=file.content_type or "application/octet-stream",
            content=content,
        ),
    )


@app.post("/api/documents/{doc_id}/delete")
def documents_soft_delete(
    doc_id: str,
    payload: DocumentSoftDeletePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return doc_svc.soft_delete_document(
        tenant_db,
        actor,
        doc_id=doc_id,
        reason=payload.reason or "",
        admin_override=payload.admin_override,
    )


@app.post("/api/documents/{doc_id}/restore")
def documents_restore(
    doc_id: str,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return doc_svc.restore_document(
        tenant_db,
        actor,
        doc_id=doc_id,
    )


# ---------------------------------------------------------------------------
# Enterprise Accounting Core, Double-Entry GL, Tax, Bank Recon, FX & Statements
# ---------------------------------------------------------------------------


class GLAccountCreatePayload(BaseModel):
    code: str = Field(..., min_length=2, max_length=32)
    name: str = Field(..., min_length=2, max_length=255)
    name_ar: Optional[str] = Field(None, max_length=255)
    account_type: str = Field(..., min_length=4, max_length=24)
    normal_balance: Optional[str] = Field(None, max_length=6)
    parent_code: Optional[str] = Field(None, max_length=32)
    is_control: bool = False
    is_posting: bool = True
    currency: str = Field("USD", max_length=8)
    cash_flow_category: str = Field("operating", max_length=24)


class GLJournalLinePayload(BaseModel):
    account_code: str = Field(..., min_length=2, max_length=32)
    description: Optional[str] = Field(None, max_length=500)
    party_type: Optional[str] = Field(None, max_length=32)
    party_id: Optional[str] = Field(None, max_length=128)
    cost_center: Optional[str] = Field(None, max_length=64)
    currency: str = Field("USD", max_length=8)
    debit_usd: float = Field(0.0, ge=0.0)
    credit_usd: float = Field(0.0, ge=0.0)
    debit_orig: Optional[float] = Field(None, ge=0.0)
    credit_orig: Optional[float] = Field(None, ge=0.0)


class GLJournalCreatePayload(BaseModel):
    entry_date: str = Field(..., min_length=10, max_length=10)
    description: str = Field(..., min_length=3, max_length=500)
    entry_type: str = Field("manual", max_length=32)
    currency: str = Field("USD", max_length=8)
    fx_regime: str = Field("STANDARD", max_length=24)
    fx_rate_to_usd: float = Field(1.0, gt=0.0)
    lines: list[GLJournalLinePayload] = Field(..., min_length=2)


class GLJournalReversePayload(BaseModel):
    reason: str = Field(..., min_length=5, max_length=500)
    reversal_date: Optional[str] = Field(None, min_length=10, max_length=10)


class TaxCodeCreatePayload(BaseModel):
    code: str = Field(..., min_length=2, max_length=32)
    name: str = Field(..., min_length=2, max_length=150)
    tax_type: str = Field(..., min_length=3, max_length=16)
    rate_pct: float = Field(0.0, ge=0.0, le=100.0)
    effective_from: str = Field("2025-01-01", min_length=10, max_length=10)
    gl_account_code: Optional[str] = Field(None, max_length=32)


class BankStatementLineInput(BaseModel):
    statement_date: str = Field(..., min_length=10, max_length=10)
    value_date: Optional[str] = Field(None, min_length=10, max_length=10)
    reference_no: Optional[str] = Field(None, max_length=150)
    description: str = Field("", max_length=500)
    currency: str = Field("USD", max_length=8)
    amount_orig: Optional[float] = None
    amount_usd: float


class BankStatementImportPayload(BaseModel):
    gl_account_code: str = Field("1100", max_length=32)
    bank_account_id: Optional[str] = None
    lines: list[BankStatementLineInput] = Field(..., min_length=1)


class BankReconcileFinalizePayload(BaseModel):
    gl_account_code: str = Field("1100", max_length=32)
    bank_account_id: Optional[str] = None
    statement_date: str = Field(..., min_length=10, max_length=10)
    statement_ending_balance_usd: float
    notes: Optional[str] = Field(None, max_length=500)


class FxRevaluationPayload(BaseModel):
    as_of_date: str = Field(..., min_length=10, max_length=10)
    fx_regime: str = Field("STANDARD", max_length=24)
    closing_rates_override: Optional[dict[str, float]] = None


class FiscalYearClosePayload(BaseModel):
    reason: str = Field("Year-end P&L close to Retained Earnings", min_length=5, max_length=500)


@app.get("/api/accounting/coa")
def accounting_list_coa(
    request: Request,
    active_only: bool = Query(True),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return {"accounts": acct_svc.list_coa(tenant_db, active_only=active_only)}


@app.post("/api/accounting/coa", status_code=201)
def accounting_create_account(
    payload: GLAccountCreatePayload,
    request: Request,
    response: Response,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/accounting/coa",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: acct_svc.create_gl_account(tenant_db, body),
    )


@app.get("/api/accounting/journals")
def accounting_list_journals(
    request: Request,
    period: Optional[str] = Query(None),
    entry_type: Optional[str] = Query(None),
    account_code: Optional[str] = Query(None),
    party_type: Optional[str] = Query(None),
    party_id: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    limit: int = Query(100, ge=1, le=500),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return {
        "journals": acct_svc.list_journal_entries(
            tenant_db,
            period=period,
            entry_type=entry_type,
            account_code=account_code,
            party_type=party_type,
            party_id=party_id,
            date_from=date_from,
            date_to=date_to,
            limit=limit,
        )
    }


@app.post("/api/accounting/journals", status_code=201)
def accounting_post_journal(
    payload: GLJournalCreatePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/accounting/journals",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: acct_svc.post_journal_entry(
            tenant_db,
            actor=actor,
            entry_date=body["entry_date"],
            description=body["description"],
            lines=body["lines"],
            entry_type=body["entry_type"],
            currency=body["currency"],
            fx_regime=body["fx_regime"],
            fx_rate_to_usd=body["fx_rate_to_usd"],
        ),
    )


@app.post("/api/accounting/journals/{journal_id}/reverse", status_code=201)
def accounting_reverse_journal(
    journal_id: str,
    payload: GLJournalReversePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/accounting/journals/{journal_id}/reverse",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: acct_svc.reverse_journal_entry(
            tenant_db,
            journal_id=journal_id,
            actor=actor,
            reason=body["reason"],
            reversal_date=body.get("reversal_date"),
        ),
    )


@app.get("/api/accounting/trial-balance")
def accounting_trial_balance(
    request: Request,
    as_of_date: Optional[str] = Query(None),
    period_start: Optional[str] = Query(None),
    period_end: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_trial_balance(
        tenant_db, as_of_date=as_of_date, period_start=period_start, period_end=period_end
    )


@app.get("/api/accounting/statements/income")
def accounting_income_statement(
    request: Request,
    period_start: str = Query("2026-01-01"),
    period_end: str = Query("2026-12-31"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_income_statement_ias1(tenant_db, period_start=period_start, period_end=period_end)


@app.get("/api/accounting/statements/balance-sheet")
def accounting_balance_sheet(
    request: Request,
    as_of_date: str = Query("2026-12-31"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_balance_sheet_ias1(tenant_db, as_of_date=as_of_date)


@app.get("/api/accounting/statements/cash-flow")
def accounting_cash_flow(
    request: Request,
    period_start: str = Query("2026-01-01"),
    period_end: str = Query("2026-12-31"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_cash_flow_statement_ias7(tenant_db, period_start=period_start, period_end=period_end)


@app.get("/api/accounting/aging")
def accounting_ar_ap_aging(
    request: Request,
    as_of_date: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_ar_ap_aging_report(tenant_db, as_of_date=as_of_date)


@app.get("/api/accounting/tax/codes")
def accounting_list_tax_codes(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return {"tax_codes": acct_svc.list_tax_codes(tenant_db)}


@app.post("/api/accounting/tax/codes", status_code=201)
def accounting_create_tax_code(
    payload: TaxCodeCreatePayload,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.create_tax_code(tenant_db, payload.model_dump())


@app.get("/api/accounting/tax/summary")
def accounting_tax_summary(
    request: Request,
    period_start: Optional[str] = Query(None),
    period_end: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_tax_summary_report(tenant_db, period_start=period_start, period_end=period_end)


@app.get("/api/accounting/bank-reconciliation")
def accounting_list_bank_reconciliation(
    request: Request,
    gl_account_code: str = Query("1100"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.list_bank_reconciliations(tenant_db, gl_account_code=gl_account_code)


@app.post("/api/accounting/bank-reconciliation/import", status_code=201)
def accounting_import_bank_statement(
    payload: BankStatementImportPayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return acct_svc.import_bank_statement_lines(
        tenant_db,
        actor=actor,
        lines=body["lines"],
        gl_account_code=body["gl_account_code"],
        bank_account_id=body.get("bank_account_id"),
    )


@app.post("/api/accounting/bank-reconciliation/auto-match")
def accounting_auto_match_bank(
    request: Request,
    gl_account_code: str = Query("1100"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.auto_match_bank_statement_lines(tenant_db, gl_account_code=gl_account_code)


@app.post("/api/accounting/bank-reconciliation/finalize", status_code=201)
def accounting_finalize_bank_reconciliation(
    payload: BankReconcileFinalizePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return acct_svc.finalize_bank_reconciliation(
        tenant_db,
        actor=actor,
        statement_date=body["statement_date"],
        statement_ending_balance_usd=body["statement_ending_balance_usd"],
        gl_account_code=body["gl_account_code"],
        bank_account_id=body.get("bank_account_id"),
        notes=body.get("notes"),
    )


@app.post("/api/accounting/fx/revalue", status_code=201)
def accounting_fx_revalue(
    payload: FxRevaluationPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/accounting/fx/revalue",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: acct_svc.run_ias21_fx_revaluation(
            tenant_db,
            master_db,
            actor=actor,
            as_of_date=body["as_of_date"],
            fx_regime=body["fx_regime"],
            closing_rates_override=body.get("closing_rates_override"),
        ),
    )


@app.post("/api/accounting/fiscal-years/{year_code}/close", status_code=201)
def accounting_close_fiscal_year(
    year_code: str,
    payload: FiscalYearClosePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint=f"POST:/api/accounting/fiscal-years/{year_code}/close",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: acct_svc.close_fiscal_year(
            tenant_db,
            year_code=year_code,
            actor=actor,
            reason=body["reason"],
        ),
    )


# ---------------------------------------------------------------------------
# Full Sub-Ledger Accounts (Clients AR, Subcontractors AP, Water Sources AP),
# Party Payments/Advances, Credit/Debit Notes, Reconciliation & IFRS Exports
# ---------------------------------------------------------------------------

class PartyPaymentPayload(BaseModel):
    direction: str = Field(..., description="receipt | payout | advance | advance_offset")
    party_type: str = Field(..., description="client | subcontractor | water_source")
    party_id: str = Field(..., min_length=1, max_length=128)
    amount_usd: float = Field(..., gt=0.0)
    payment_date: Optional[str] = Field(None, min_length=10, max_length=10)
    payment_method: str = Field("BANK_TRANSFER", max_length=64)
    bank_reference: Optional[str] = Field(None, max_length=150)
    invoice_or_cert_id: Optional[str] = Field(None, max_length=128)
    notes: Optional[str] = Field(None, max_length=500)
    cash_account_code: str = Field("1100", max_length=32)


class CreditDebitNotePayload(BaseModel):
    note_type: str = Field(..., description="credit_note | debit_note")
    party_type: str = Field(..., description="client | subcontractor | water_source")
    party_id: str = Field(..., min_length=1, max_length=128)
    amount_usd: float = Field(..., gt=0.0)
    reason: str = Field(..., min_length=3, max_length=500)
    entry_date: Optional[str] = Field(None, min_length=10, max_length=10)
    invoice_or_cert_id: Optional[str] = Field(None, max_length=128)


class WaterSourceChargePayload(BaseModel):
    source_id: str = Field(..., min_length=1, max_length=128)
    entry_date: Optional[str] = Field(None, min_length=10, max_length=10)
    due_date: Optional[str] = Field(None, min_length=10, max_length=10)
    volume_m3: Optional[float] = Field(None, gt=0.0)
    rate_per_m3_usd: Optional[float] = Field(None, ge=0.0)
    amount_usd: Optional[float] = Field(None, gt=0.0)
    reference_id: Optional[str] = Field(None, max_length=128)
    reference_no: Optional[str] = Field(None, max_length=64)
    description: Optional[str] = Field(None, max_length=500)


def _authorize_party_statement_access(
    actor: Mapping[str, Any],
    party_type: str,
    party_id: str,
) -> tuple[str, str]:
    """
    Enforces strict 5-portal RBAC isolation on Statement of Account endpoints:
      - vendor_admin: unrestricted across client, subcontractor, water_source
      - client_portal: ONLY party_type='client' AND own client_id (or 'me')
      - subcontractor_portal: ONLY party_type='subcontractor' AND own subcontractor_id (or 'me')
      - water_source_portal: ONLY party_type='water_source' AND own source_id (or 'me')
      - beneficiary_portal: ALWAYS 403 Forbidden
    """
    clean_pt = str(party_type or "").strip().lower()
    if clean_pt not in ("client", "subcontractor", "water_source"):
        raise HTTPException(status_code=400, detail="party_type must be client, subcontractor, or water_source.")
    role = normalize_role(actor.get("role"))
    req_pid = str(party_id or "").strip()

    if role == "vendor_admin":
        if not req_pid or req_pid == "me":
            raise HTTPException(status_code=400, detail="Explicit party_id is required for Vendor Admin.")
        return clean_pt, req_pid

    if role == "client_portal":
        if clean_pt != "client":
            raise HTTPException(status_code=403, detail="Client Portal can only access its own Client Statement of Account.")
        own_id = str(actor.get("client_id") or "").strip()
        if not own_id:
            raise HTTPException(status_code=403, detail="Authenticated Client account has no bound client_id.")
        resolved = own_id if req_pid == "me" else req_pid
        if resolved != own_id:
            raise HTTPException(status_code=403, detail="Cross-client Statement of Account access denied.")
        return clean_pt, resolved

    if role == "subcontractor_portal":
        if clean_pt != "subcontractor":
            raise HTTPException(status_code=403, detail="Subcontractor Portal can only access its own Subcontractor Statement of Account.")
        own_id = str(actor.get("subcontractor_id") or "").strip()
        if not own_id:
            raise HTTPException(status_code=403, detail="Authenticated Subcontractor account has no bound subcontractor_id.")
        resolved = own_id if req_pid == "me" else req_pid
        if resolved != own_id:
            raise HTTPException(status_code=403, detail="Cross-subcontractor Statement of Account access denied.")
        return clean_pt, resolved

    if role == "water_source_portal":
        if clean_pt != "water_source":
            raise HTTPException(status_code=403, detail="Water Source Portal can only access its own Water Source Statement of Account.")
        own_id = str(actor.get("source_id") or "").strip()
        if not own_id:
            raise HTTPException(status_code=403, detail="Authenticated Water Source account has no bound source_id.")
        resolved = own_id if req_pid == "me" else req_pid
        if resolved != own_id:
            raise HTTPException(status_code=403, detail="Cross-source Statement of Account access denied.")
        return clean_pt, resolved

    raise HTTPException(status_code=403, detail="Accounting statements are not accessible for this portal role.")


@app.get("/api/accounting/subledgers/{party_type}")
def accounting_list_subledger(
    party_type: str,
    request: Request,
    as_of_date: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_party_subledger_summary(
        tenant_db,
        party_type=party_type,
        as_of_date=as_of_date,
        date_from=date_from,
        date_to=date_to,
        search=search,
    )


@app.get("/api/accounting/subledgers/{party_type}/{party_id}/statement")
def accounting_party_statement(
    party_type: str,
    party_id: str,
    request: Request,
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    clean_pt, resolved_pid = _authorize_party_statement_access(actor, party_type, party_id)
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_party_statement_of_account(
        tenant_db,
        party_type=clean_pt,
        party_id=resolved_pid,
        date_from=date_from,
        date_to=date_to,
    )


@app.get("/api/accounting/subledgers/{party_type}/{party_id}/statement/export-pdf")
def accounting_party_statement_export_pdf(
    party_type: str,
    party_id: str,
    request: Request,
    lang: str = Query("en"),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    clean_pt, resolved_pid = _authorize_party_statement_access(actor, party_type, party_id)
    tenant, tenant_db = require_tenant_context(request)
    filename, pdf_bytes = acct_svc.export_party_statement_pdf(
        tenant_db,
        tenant,
        party_type=clean_pt,
        party_id=resolved_pid,
        lang=lang,
        date_from=date_from,
        date_to=date_to,
    )
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/accounting/subledgers/{party_type}/{party_id}/statement/export-csv")
def accounting_party_statement_export_csv(
    party_type: str,
    party_id: str,
    request: Request,
    lang: str = Query("en"),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    clean_pt, resolved_pid = _authorize_party_statement_access(actor, party_type, party_id)
    tenant, tenant_db = require_tenant_context(request)
    filename, csv_bytes = acct_svc.export_party_statement_csv(
        tenant_db,
        tenant,
        party_type=clean_pt,
        party_id=resolved_pid,
        lang=lang,
        date_from=date_from,
        date_to=date_to,
    )
    return Response(
        content=csv_bytes,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/accounting/payments", status_code=201)
def accounting_record_party_payment(
    payload: PartyPaymentPayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/accounting/payments",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: acct_svc.record_party_payment(
            tenant_db,
            actor=actor,
            direction=body["direction"],
            party_type=body["party_type"],
            party_id=body["party_id"],
            amount_usd=body["amount_usd"],
            payment_date=body.get("payment_date"),
            payment_method=body["payment_method"],
            bank_reference=body.get("bank_reference"),
            invoice_or_cert_id=body.get("invoice_or_cert_id"),
            notes=body.get("notes"),
            cash_account_code=body["cash_account_code"],
        ),
    )


@app.post("/api/accounting/credit-debit-notes", status_code=201)
def accounting_post_credit_debit_note(
    payload: CreditDebitNotePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/accounting/credit-debit-notes",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: acct_svc.post_credit_debit_note(
            tenant_db,
            actor=actor,
            note_type=body["note_type"],
            party_type=body["party_type"],
            party_id=body["party_id"],
            amount_usd=body["amount_usd"],
            reason=body["reason"],
            entry_date=body.get("entry_date"),
            invoice_or_cert_id=body.get("invoice_or_cert_id"),
        ),
    )


@app.post("/api/accounting/water-source-charges", status_code=201)
def accounting_post_water_source_charge(
    payload: WaterSourceChargePayload,
    request: Request,
    response: Response,
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    body = payload.model_dump()
    return _run_idempotent(
        request,
        response,
        scope=f"tenant:{tenant['id']}",
        endpoint="POST:/api/accounting/water-source-charges",
        payload=body,
        status_code=201,
        master_db=master_db,
        handler=lambda: acct_svc.post_water_source_charge_to_gl(
            tenant_db,
            source_id=body["source_id"],
            actor=actor,
            entry_date=body.get("entry_date"),
            due_date=body.get("due_date"),
            volume_m3=body.get("volume_m3"),
            rate_per_m3_usd=body.get("rate_per_m3_usd"),
            amount_usd=body.get("amount_usd"),
            reference_id=body.get("reference_id"),
            reference_no=body.get("reference_no"),
            description=body.get("description"),
        ),
    )


@app.get("/api/accounting/reconciliation")
def accounting_gl_subledger_reconciliation(
    request: Request,
    as_of_date: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_gl_subledger_reconciliation(tenant_db, as_of_date=as_of_date)


@app.get("/api/accounting/reports/trial-balance")
def accounting_report_trial_balance(
    request: Request,
    as_of_date: Optional[str] = Query(None),
    period_start: Optional[str] = Query(None),
    period_end: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_trial_balance(
        tenant_db, as_of_date=as_of_date, period_start=period_start, period_end=period_end
    )


@app.get("/api/accounting/reports/trial-balance/export-pdf")
def accounting_report_trial_balance_pdf(
    request: Request,
    lang: str = Query("en"),
    as_of_date: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = acct_svc.export_financial_report_pdf(
        tenant_db, tenant, report_type="trial_balance", lang=lang, as_of_date=as_of_date
    )
    return Response(content=data, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@app.get("/api/accounting/reports/trial-balance/export-csv")
def accounting_report_trial_balance_csv(
    request: Request,
    lang: str = Query("en"),
    as_of_date: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = acct_svc.export_financial_report_csv(
        tenant_db, tenant, report_type="trial_balance", lang=lang, as_of_date=as_of_date
    )
    return Response(content=data, media_type="text/csv; charset=utf-8", headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@app.get("/api/accounting/reports/income-statement")
def accounting_report_income_statement(
    request: Request,
    period_start: str = Query("2026-01-01"),
    period_end: str = Query("2026-12-31"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_income_statement_ias1(tenant_db, period_start=period_start, period_end=period_end)


@app.get("/api/accounting/reports/income-statement/export-pdf")
def accounting_report_income_statement_pdf(
    request: Request,
    lang: str = Query("en"),
    period_start: str = Query("2026-01-01"),
    period_end: str = Query("2026-12-31"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = acct_svc.export_financial_report_pdf(
        tenant_db, tenant, report_type="income_statement", lang=lang, period_start=period_start, period_end=period_end
    )
    return Response(content=data, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@app.get("/api/accounting/reports/income-statement/export-csv")
def accounting_report_income_statement_csv(
    request: Request,
    lang: str = Query("en"),
    period_start: str = Query("2026-01-01"),
    period_end: str = Query("2026-12-31"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = acct_svc.export_financial_report_csv(
        tenant_db, tenant, report_type="income_statement", lang=lang, period_start=period_start, period_end=period_end
    )
    return Response(content=data, media_type="text/csv; charset=utf-8", headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@app.get("/api/accounting/reports/balance-sheet")
def accounting_report_balance_sheet(
    request: Request,
    as_of_date: str = Query("2026-12-31"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return acct_svc.get_balance_sheet_ias1(tenant_db, as_of_date=as_of_date)


@app.get("/api/accounting/reports/balance-sheet/export-pdf")
def accounting_report_balance_sheet_pdf(
    request: Request,
    lang: str = Query("en"),
    as_of_date: str = Query("2026-12-31"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = acct_svc.export_financial_report_pdf(
        tenant_db, tenant, report_type="balance_sheet", lang=lang, as_of_date=as_of_date
    )
    return Response(content=data, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@app.get("/api/accounting/reports/balance-sheet/export-csv")
def accounting_report_balance_sheet_csv(
    request: Request,
    lang: str = Query("en"),
    as_of_date: str = Query("2026-12-31"),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    filename, data = acct_svc.export_financial_report_csv(
        tenant_db, tenant, report_type="balance_sheet", lang=lang, as_of_date=as_of_date
    )
    return Response(content=data, media_type="text/csv; charset=utf-8", headers={"Content-Disposition": f'attachment; filename="{filename}"'})





