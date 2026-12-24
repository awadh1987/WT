"""
Multi-Tenant Water Trucking SaaS ERP — FastAPI Application.
- TenantMiddleware resolves Host / X-Forwarded-Host -> Redis -> platform master DB -> isolated tenant_<slug> session.
- BillingGateMiddleware enforces HTTP 402 on writes for suspended / post-grace tenants.
- Host-bound JWT & HttpOnly cookie authentication with strict RBAC isolation across
  tenant_admin / wac_admin (/api/admin/*), client / client_who (/api/client/*), and subcontractor (/api/subcontractor/*).
"""

from __future__ import annotations

import os
import re
from datetime import date
from typing import Any, Optional

from fastapi import Depends, FastAPI, File, HTTPException, Query, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from starlette.middleware.base import BaseHTTPMiddleware

import comms_chat_webhooks_service as comms_svc
import erp_service as svc
import excel_service as excel_svc
import media_and_profile_service as media_svc
import onboarding_service as onboarding_svc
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
    allow_headers=["Authorization", "Content-Type", "X-Requested-With", "X-Forwarded-Host"],
)


@app.exception_handler(ServiceError)
async def service_error_handler(_request: Request, exc: ServiceError):
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail}, headers=exc.headers)


# ---------------------------------------------------------------------------
# Middleware: Tenant Resolution + Isolated Session Lifecycle + Billing Gate
# ---------------------------------------------------------------------------

class TenantAndBillingMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        raw_host = request.headers.get("x-forwarded-host") or request.headers.get("host", "")
        clean_host = normalize_host(raw_host)
        request.state.host = clean_host
        request.state.is_platform_root = True
        request.state.tenant = None
        request.state.tenant_db = None
        request.state.billing_warning = None

        path = request.url.path
        if path in ("/health", "/docs", "/openapi.json", "/redoc"):
            return await call_next(request)

        try:
            is_root, tenant = tenant_manager.resolve_request_tenant(raw_host)
        except ServiceError as exc:
            return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})

        request.state.is_platform_root = is_root
        request.state.tenant = tenant

        if tenant is not None:
            tenant_db = tenant_manager.get_tenant_db(tenant["db_name"])
            request.state.tenant_db = tenant_db
            try:
                response = await call_next(request)
                if request.state.billing_warning:
                    response.headers["X-Billing-Warning"] = request.state.billing_warning
                return response
            finally:
                if tenant_manager._custom_tenant_factory is None:
                    tenant_db.close()

        return await call_next(request)


app.add_middleware(TenantAndBillingMiddleware)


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


class FacilityCreateRequest(BaseModel):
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
    km_asphalt: float = Field(0, ge=0)
    km_non_asphalt: float = Field(0, ge=0)
    km_pumpy: float = Field(0, ge=0)
    road_type_other: Optional[str] = None


class FacilityUpdateRequest(BaseModel):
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
    amount_usd: float = Field(..., gt=0)
    payment_method: str
    payment_method_other: Optional[str] = None
    reference_no: Optional[str] = None
    receipt_url: Optional[str] = None
    notes: Optional[str] = None
    auto_confirm: bool = False


class PaymentDecisionRequest(BaseModel):
    decision: str  # confirmed | rejected


class PlatformPaymentCreateRequest(BaseModel):
    amount_usd: float = Field(..., gt=0)
    payment_method: str
    payment_method_other: Optional[str] = None
    payment_ref: Optional[str] = None
    receipt_url: Optional[str] = None
    notes: Optional[str] = None


# ---------------------------------------------------------------------------
# Public, Health & Platform Root Endpoints
# ---------------------------------------------------------------------------

@app.get("/health")
def health():
    return {"status": "ok", "version": "3.0.0", "mode": "multi-tenant-isolated-db"}


@app.get("/api/public/tenant-info")
def public_tenant_info(request: Request):
    """Returns active subdomain white-label branding only (never leaks other tenants)."""
    return svc.get_public_tenant_info(request.state.tenant, request.state.tenant_db)


@app.get("/api/platform/plans")
def platform_plans(master_db: DBAdapter = Depends(get_master_db)):
    return master_db.fetch_all(
        "SELECT id, code, name, monthly_price_usd, max_facilities, max_subcontractors, features_json FROM billing_plans WHERE is_active = TRUE ORDER BY id ASC"
    )


# ---------------------------------------------------------------------------
# Host-Bound Auth Endpoints (/api/auth/* — Exempt from HTTP 402 Gate)
# ---------------------------------------------------------------------------

@app.post("/api/auth/login")
def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, tenant_db = require_tenant_context(request)
    onboarding_svc.assert_vendor_can_signin(master_db, str(tenant.get("slug") or ""))
    result = svc.authenticate_tenant_user(
        tenant_db=tenant_db,
        tenant=tenant,
        incoming_host=request.state.host,
        email=payload.email,
        password=payload.password,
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


@app.post("/api/auth/logout")
def logout(response: Response):
    response.delete_cookie(COOKIE_NAME, path="/", samesite="lax", secure=True, httponly=True)
    return {"logged_out": True}


@app.get("/api/auth/me")
def me(actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES))):
    return {"user": actor}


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
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, _ = require_tenant_context(request)
    return svc.submit_platform_payment(master_db, tenant, payload.model_dump())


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
    return svc.create_client(tenant_db, tenant_id=tenant["id"], payload=payload.model_dump())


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
    return svc.create_contract(tenant_db, tenant_id=tenant["id"], payload=payload.model_dump())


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
):
    tenant, tenant_db = require_tenant_context(request)
    return svc.create_subcontractor(tenant_db, tenant_id=tenant["id"], payload=payload.model_dump())


@app.get("/api/admin/lta-rates")
def admin_lta_rates(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_lta_rates(tenant_db, client_id=client_id, contract_id=contract_id)


@app.get("/api/admin/facilities")
def admin_list_facilities(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_facilities(
        tenant_db, include_lta_rates=True, client_id=client_id, contract_id=contract_id
    )


@app.post("/api/admin/facilities", status_code=201)
def admin_create_facility(
    payload: FacilityCreateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.create_facility(tenant_db, payload.model_dump())


@app.put("/api/admin/facilities/{facility_id}")
def admin_update_facility(
    facility_id: int,
    payload: FacilityUpdateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.update_facility(tenant_db, facility_id, payload.model_dump(exclude_none=True))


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
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractor_rates(
        tenant_db,
        subcontractor_id=subcontractor_id,
        client_id=client_id,
        contract_id=contract_id,
    )


@app.put("/api/admin/subcontractor-rates")
def admin_upsert_subcontractor_rate(
    payload: SubcontractorRateUpsertRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.upsert_subcontractor_rate(tenant_db, payload.model_dump())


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
    _actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.generate_client_invoice(tenant_db, payload.model_dump())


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
    actor: dict[str, Any] = Depends(require_roles(*ADMIN_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.record_invoice_payment(tenant_db, actor=actor, payload=payload.model_dump())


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

@app.get("/api/client/lta-rates")
def client_lta_rates(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_lta_rates(tenant_db, client_id=client_id, contract_id=contract_id)


@app.get("/api/client/facilities")
def client_facilities(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_facilities(
        tenant_db, include_lta_rates=True, client_id=client_id, contract_id=contract_id
    )


@app.get("/api/client/deliveries")
def client_deliveries(
    request: Request,
    facility_id: Optional[int] = Query(None),
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_deliveries(
        tenant_db,
        facility_id=facility_id,
        client_id=client_id,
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
    return svc.verify_delivery(
        tenant_db, actor=actor, delivery_id=delivery_id, status=payload.status, remarks=payload.remarks
    )


@app.get("/api/client/invoices")
def client_invoices(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_client_invoices(tenant_db, client_id=client_id, contract_id=contract_id)


@app.post("/api/client/payments", status_code=201)
def client_submit_payment(
    payload: InvoicePaymentCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    data = payload.model_dump()
    data["auto_confirm"] = False
    return svc.record_invoice_payment(tenant_db, actor=actor, payload=data)


@app.get("/api/client/payments")
def client_list_payments(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_invoice_payments(tenant_db, invoice_type="client")


# ---------------------------------------------------------------------------
# Subcontractor Portal Endpoints (/api/subcontractor/* — Role: subcontractor ONLY)
# Strictly HTTP 403 on LTA rates, client invoices, and margins.
# ---------------------------------------------------------------------------

@app.get("/api/subcontractor/facilities")
def subcontractor_facilities(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_facilities(
        tenant_db,
        include_lta_rates=False,
        subcontractor_id=actor["sub"],
        client_id=client_id,
        contract_id=contract_id,
    )


@app.get("/api/subcontractor/rates")
def subcontractor_own_rates(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractor_rates(
        tenant_db, subcontractor_id=actor["sub"], client_id=client_id, contract_id=contract_id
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
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_deliveries(
        tenant_db,
        facility_id=facility_id,
        client_id=client_id,
        contract_id=contract_id,
        pod_signed=pod_signed,
        start_date=start_date.isoformat() if start_date else None,
        end_date=end_date.isoformat() if end_date else None,
        subcontractor_id=actor["sub"],
    )


@app.post("/api/subcontractor/deliveries", status_code=201)
def subcontractor_create_delivery(
    payload: DeliveryCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.create_delivery(tenant_db, actor=actor, payload=payload.model_dump())


@app.get("/api/subcontractor/invoices")
def subcontractor_list_invoices(
    request: Request,
    client_id: Optional[str] = Query(None),
    contract_id: Optional[str] = Query(None),
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractor_invoices(
        tenant_db, subcontractor_id=actor["sub"], client_id=client_id, contract_id=contract_id
    )


@app.post("/api/subcontractor/invoices", status_code=201)
def subcontractor_submit_invoice(
    payload: SubcontractorInvoiceSubmitRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.submit_subcontractor_invoice(
        tenant_db, subcontractor_id=actor["sub"], payload=payload.model_dump()
    )


@app.get("/api/subcontractor/payouts")
def subcontractor_payouts(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_invoice_payments(tenant_db, subcontractor_id=actor["sub"])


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
    _actor: dict[str, Any] = Depends(require_roles(*CLIENT_ROLES)),
):
    """Client export strictly excludes subcontractor costs and gross margins."""
    tenant, tenant_db = require_tenant_context(request)
    filename, payload = excel_svc.export_client_budget_workbook(
        tenant_db,
        tenant,
        include_margins=False,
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
    password: str = Field(..., min_length=8)
    vendor_id: Optional[str] = None
    client_id: Optional[str] = None
    subcontractor_id: Optional[str] = None
    source_id: Optional[str] = None
    beneficiary_id: Optional[int] = None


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
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.create_portal_user(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(),
    )


@app.get("/api/users")
def portal_list_users(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return {"users": wts.list_portal_users(tenant_db, tenant_id=str(tenant["id"]), actor=actor)}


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
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.create_dispatch_trip(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        payload=payload.model_dump(),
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
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.settle_trip_ar_ap(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        trip_id=trip_id,
        payload=payload.model_dump(),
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
    client_id: Optional[str] = None
    subcontractor_id: Optional[str] = None
    source_id: Optional[str] = None
    beneficiary_id: Optional[int] = None
    ttl_hours: int = Field(default=72, ge=1, le=720)
    single_use: bool = True
    max_uses: int = Field(default=1, ge=1, le=50)


class PortalInviteRedeemPayload(BaseModel):
    portal_role: str
    token: str


@app.post("/api/invites")
def portal_create_invite(
    payload: PortalInviteCreatePayload,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*(ADMIN_ROLES + CLIENT_ROLES))),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.create_portal_invite_link(
        tenant_db,
        tenant_id=str(tenant["id"]),
        tenant_slug=str(tenant["slug"]),
        actor=actor,
        payload=payload.model_dump(),
    )


@app.get("/api/invites")
def portal_list_invites(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles(*(ADMIN_ROLES + CLIENT_ROLES))),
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
    actor: dict[str, Any] = Depends(require_roles(*(ADMIN_ROLES + CLIENT_ROLES))),
):
    tenant, tenant_db = require_tenant_context(request)
    return wts.revoke_portal_invite_link(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        invite_id=invite_id,
    )


@app.post("/api/invites/redeem")
def portal_redeem_invite(
    payload: PortalInviteRedeemPayload,
    request: Request,
    response: Response,
):
    tenant, tenant_db = require_tenant_context(request)
    result = wts.redeem_portal_invite_link(
        tenant_db,
        tenant_id=str(tenant["id"]),
        tenant_slug=str(tenant["slug"]),
        incoming_host=request.state.host,
        portal_role=payload.portal_role,
        raw_token=payload.token,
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


class TenantSubscriptionStatusPayload(BaseModel):
    subscription_status: str  # trial | active | past_due | suspended
    reason: Optional[str] = Field(default=None, max_length=500)


VALID_SUBSCRIPTION_STATUSES = {"trial", "active", "past_due", "suspended"}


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
        "SELECT id, email, full_name, is_active FROM super_admins WHERE id = :uid",
        {"uid": sub},
    )
    if not admin_row or not bool(admin_row.get("is_active")):
        raise HTTPException(status_code=401, detail="Super admin account is missing or inactive.")
    enriched = dict(claims)
    enriched["email"] = str(admin_row["email"])
    enriched["full_name"] = str(admin_row["full_name"])
    enriched["role"] = "super_admin"
    enriched["canonical_role"] = "super_admin"
    return enriched


@app.post("/api/platform/auth/login")
def platform_super_admin_login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    master_db: DBAdapter = Depends(get_master_db),
):
    if not request.state.is_platform_root:
        raise HTTPException(
            status_code=403,
            detail="Platform super_admin login is only permitted on the platform root host.",
        )
    clean_email = (payload.email or "").strip().lower()
    if not clean_email or not payload.password or not str(payload.password).strip():
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    admin_row = master_db.fetch_one(
        "SELECT id, email, password_hash, full_name, is_active FROM super_admins WHERE lower(email) = :email",
        {"email": clean_email},
    )
    if not admin_row or not bool(admin_row.get("is_active")):
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    stored_hash = str(admin_row.get("password_hash") or "")
    if not stored_hash.startswith("scrypt$") or not verify_password_scrypt(payload.password, stored_hash):
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    token = create_host_bound_token(
        user_id=str(admin_row["id"]),
        email=str(admin_row["email"]),
        full_name=str(admin_row["full_name"]),
        role="super_admin",
        tenant_id="platform",
        tenant_slug="platform",
        host=request.state.host,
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
            "host": request.state.host,
        },
    }


@app.get("/api/platform/auth/me")
def platform_super_admin_me(
    actor: dict[str, Any] = Depends(require_platform_operator),
):
    return {"user": actor}


@app.post("/api/platform/auth/logout")
def platform_super_admin_logout(response: Response):
    response.delete_cookie(COOKIE_NAME, path="/", samesite="lax", secure=True, httponly=True)
    return {"logged_out": True}


@app.get("/api/platform/tenants")
def platform_list_tenants(
    _actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    rows = master_db.fetch_all(
        """
        SELECT id, slug, subdomain, db_name, org_name, plan_tier, subscription_status, is_active, created_at, updated_at
        FROM tenants
        ORDER BY created_at DESC
        """
    )
    return {"tenants": rows}


@app.patch("/api/platform/tenants/{slug}/subscription-status")
def platform_update_tenant_subscription_status(
    slug: str,
    payload: TenantSubscriptionStatusPayload,
    actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    clean_slug = slug.strip().lower()
    next_status = (payload.subscription_status or "").strip().lower()
    if next_status not in VALID_SUBSCRIPTION_STATUSES:
        raise HTTPException(
            status_code=400,
            detail=f"subscription_status must be one of {sorted(VALID_SUBSCRIPTION_STATUSES)}.",
        )
    tenant = master_db.fetch_one(
        "SELECT id, slug, subdomain, custom_domain, subscription_status FROM tenants WHERE lower(slug) = :slug",
        {"slug": clean_slug},
    )
    if not tenant:
        raise HTTPException(status_code=404, detail=f"Tenant '{clean_slug}' not found.")

    from datetime import datetime, timezone
    import uuid as _uuid

    now_iso = datetime.now(timezone.utc).isoformat()
    master_db.execute(
        "UPDATE tenants SET subscription_status = :st, updated_at = :now WHERE id = :tid",
        {"st": next_status, "now": now_iso, "tid": str(tenant["id"])},
    )
    master_db.execute(
        "UPDATE platform_subscriptions SET status = :st, updated_at = :now WHERE tenant_id = :tid",
        {"st": next_status, "now": now_iso, "tid": str(tenant["id"])},
    )
    master_db.execute(
        """
        INSERT INTO onboarding_audit_logs (
            id, tenant_slug, actor_user_id, actor_role, action, outcome, reason, created_at
        )
        VALUES (:id, :slug, :uid, 'super_admin', 'billing_gate.status_changed', 'allowed', :reason, :now)
        """,
        {
            "id": str(_uuid.uuid4()),
            "slug": clean_slug,
            "uid": str(actor["sub"]),
            "reason": (payload.reason or f"Changed subscription_status from {tenant['subscription_status']} to {next_status}").strip(),
            "now": now_iso,
        },
    )
    master_db.commit()
    tenant_manager.invalidate_tenant(dict(tenant))
    updated = master_db.fetch_one(
        "SELECT id, slug, subdomain, db_name, org_name, plan_tier, subscription_status, is_active, updated_at FROM tenants WHERE id = :tid",
        {"tid": str(tenant["id"])},
    )
    return {"tenant": updated}


@app.post("/api/onboarding/requests", status_code=201)
def public_submit_vendor_onboarding(
    payload: VendorOnboardingCreatePayload,
    request: Request,
    master_db: DBAdapter = Depends(get_master_db),
):
    client_ip = (request.client.host if request.client else "unknown")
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
    actor: dict[str, Any] = Depends(require_platform_operator),
    master_db: DBAdapter = Depends(get_master_db),
):
    return onboarding_svc.review_vendor_onboarding_request(
        master_db,
        request_id=request_id,
        actor=actor,
        decision=payload.decision,
        reason=payload.reason,
        dry_run=payload.dry_run,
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
    actor: dict[str, Any] = Depends(require_platform_operator),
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
    actor: dict[str, Any] = Depends(require_roles(*ALL_PORTAL_ROLES)),
):
    tenant, tenant_db = require_tenant_context(request)
    return media_svc.change_own_password(
        tenant_db,
        tenant_id=str(tenant["id"]),
        actor=actor,
        current_password=payload.current_password,
        new_password=payload.new_password,
        sign_out_other_devices=payload.sign_out_other_devices,
    )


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
    actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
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
    _actor: dict[str, Any] = Depends(require_roles("vendor_admin")),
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



