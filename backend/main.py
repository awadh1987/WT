"""
WAC Multi-Tenant Water Trucking SaaS ERP — FastAPI Application (Phase 2).
- TenantMiddleware resolves Host / X-Forwarded-Host -> Redis -> wac_platform_master -> isolated tenant_<slug> session.
- BillingGateMiddleware enforces HTTP 402 on writes for suspended / post-grace tenants.
- Host-bound JWT & HttpOnly cookie authentication with strict RBAC isolation across
  wac_admin (/api/admin/*), client_who (/api/client/*), and subcontractor (/api/subcontractor/*).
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

import erp_service as svc
import excel_service as excel_svc
from auth import (
    COOKIE_NAME,
    authenticate_request_context,
    normalize_host,
)
from billing_gate import evaluate_billing_gate
from db_adapter import DBAdapter, ServiceError
from tenant_manager import ROOT_DOMAIN, tenant_manager

# ---------------------------------------------------------------------------
# FastAPI App & Safe Subdomain CORS (never wildcard * with credentials)
# ---------------------------------------------------------------------------

app = FastAPI(
    title="WAC Multi-Tenant Water Trucking ERP API",
    version="3.0.0",
    description="Database-per-tenant PostgreSQL isolation, HTTP 402 billing gates, white-label branding, and strict portal RBAC.",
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
            try:
                gate = evaluate_billing_gate(tenant, method=request.method, path=path)
                request.state.billing_warning = gate.get("warning")
            except ServiceError as exc:
                return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})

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


def require_roles(*allowed_roles: str):
    role_set = set(allowed_roles)

    def _dependency(request: Request) -> dict[str, Any]:
        tenant, _ = require_tenant_context(request)
        try:
            return authenticate_request_context(
                method=request.method,
                headers=request.headers,
                cookies=request.cookies,
                incoming_host=request.state.host,
                tenant=tenant,
                allowed_roles=role_set,
            )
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


class FacilityCreateRequest(BaseModel):
    name: str
    hub_fo: str
    hub_fo_other: Optional[str] = None
    destination: str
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
    water_cost_m3: float = Field(0, ge=0)
    asphalt_km_rate: float = Field(0, ge=0)
    non_asphalt_km_rate: float = Field(0, ge=0)
    pumpy_km_rate: float = Field(0, ge=0)


class DeliveryCreateRequest(BaseModel):
    facility_id: int
    delivery_date: date
    qty_liters: int = Field(..., ge=0)
    waybill_no: Optional[str] = None
    truck_plate: Optional[str] = None
    driver_name: Optional[str] = None
    frc_mg_l: Optional[float] = Field(None, ge=0, le=5.0)
    tanker_clean: bool = True
    remarks: Optional[str] = None


class DeliveryVerifyRequest(BaseModel):
    status: str  # Pending | Verified | Rejected
    remarks: Optional[str] = None


class ClientInvoiceGenerateRequest(BaseModel):
    period_start: date
    period_end: date
    client_name: str = "WHO Yemen"
    facility_ids: Optional[list[int]] = None
    tax_usd: float = Field(0.0, ge=0)
    due_date: Optional[date] = None
    notes: Optional[str] = None
    is_credit_adjustment: bool = False
    adjustment_reason: Optional[str] = None


class SubcontractorInvoiceSubmitRequest(BaseModel):
    period_start: date
    period_end: date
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
def login(payload: LoginRequest, request: Request, response: Response):
    tenant, tenant_db = require_tenant_context(request)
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
        samesite="none",
        max_age=28800,
    )
    return result


@app.post("/api/auth/logout")
def logout(response: Response):
    response.delete_cookie(COOKIE_NAME, samesite="none", secure=True)
    return {"logged_out": True}


@app.get("/api/auth/me")
def me(actor: dict[str, Any] = Depends(require_roles("wac_admin", "client_who", "subcontractor"))):
    return {"user": actor}


# ---------------------------------------------------------------------------
# Billing Endpoints (/api/billing/* — Exempt from HTTP 402 Gate)
# ---------------------------------------------------------------------------

@app.get("/api/billing/payment-methods")
def billing_payment_methods():
    return svc.PAYMENT_METHODS


@app.get("/api/billing/status")
def billing_status(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, _ = require_tenant_context(request)
    return svc.get_tenant_billing_status(master_db, tenant)


@app.post("/api/billing/payments")
def billing_submit_payment(
    payload: PlatformPaymentCreateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
    master_db: DBAdapter = Depends(get_master_db),
):
    tenant, _ = require_tenant_context(request)
    return svc.submit_platform_payment(master_db, tenant, payload.model_dump())


# ---------------------------------------------------------------------------
# Tenant Admin Portal Endpoints (/api/admin/* — Role: wac_admin ONLY)
# ---------------------------------------------------------------------------

@app.put("/api/admin/branding")
def admin_update_branding(
    payload: BrandingUpdateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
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


@app.get("/api/admin/lta-rates")
def admin_lta_rates(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_lta_rates(tenant_db)


@app.get("/api/admin/facilities")
def admin_list_facilities(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_facilities(tenant_db, include_lta_rates=True)


@app.post("/api/admin/facilities", status_code=201)
def admin_create_facility(
    payload: FacilityCreateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.create_facility(tenant_db, payload.model_dump())


@app.put("/api/admin/facilities/{facility_id}")
def admin_update_facility(
    facility_id: int,
    payload: FacilityUpdateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.update_facility(tenant_db, facility_id, payload.model_dump(exclude_none=True))


@app.delete("/api/admin/facilities/{facility_id}")
def admin_delete_facility(
    facility_id: int,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.delete_facility(tenant_db, facility_id)


@app.get("/api/admin/subcontractor-rates")
def admin_list_subcontractor_rates(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractor_rates(tenant_db)


@app.put("/api/admin/subcontractor-rates")
def admin_upsert_subcontractor_rate(
    payload: SubcontractorRateUpsertRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.upsert_subcontractor_rate(tenant_db, payload.model_dump())


@app.get("/api/admin/margins")
def admin_margins(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.get_gross_margin_analytics(tenant_db)


@app.get("/api/admin/deliveries")
def admin_list_deliveries(
    request: Request,
    facility_id: Optional[int] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    status: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_deliveries(
        tenant_db,
        facility_id=facility_id,
        start_date=start_date.isoformat() if start_date else None,
        end_date=end_date.isoformat() if end_date else None,
        status=status,
    )


@app.post("/api/admin/deliveries", status_code=201)
def admin_create_delivery(
    payload: DeliveryCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.create_delivery(tenant_db, actor=actor, payload=payload.model_dump())


@app.patch("/api/admin/deliveries/{delivery_id}/verify")
def admin_verify_delivery(
    delivery_id: int,
    payload: DeliveryVerifyRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.verify_delivery(
        tenant_db, actor=actor, delivery_id=delivery_id, status=payload.status, remarks=payload.remarks
    )


@app.get("/api/admin/client-invoices")
def admin_list_client_invoices(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_client_invoices(tenant_db)


@app.post("/api/admin/client-invoices", status_code=201)
def admin_generate_client_invoice(
    payload: ClientInvoiceGenerateRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.generate_client_invoice(tenant_db, payload.model_dump())


@app.patch("/api/admin/client-invoices/{invoice_id}/issue")
def admin_issue_client_invoice(
    invoice_id: str,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.update_client_invoice_status(tenant_db, invoice_id, "issued")


@app.patch("/api/admin/client-invoices/{invoice_id}/void")
def admin_void_client_invoice(
    invoice_id: str,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.update_client_invoice_status(tenant_db, invoice_id, "void")


@app.get("/api/admin/subcontractor-invoices")
def admin_list_subcontractor_invoices(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractor_invoices(tenant_db)


@app.patch("/api/admin/subcontractor-invoices/{invoice_id}/review")
def admin_review_subcontractor_invoice(
    invoice_id: str,
    payload: SubcontractorInvoiceReviewRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.review_subcontractor_invoice(
        tenant_db, invoice_id=invoice_id, decision=payload.decision, notes=payload.notes
    )


@app.get("/api/admin/payments")
def admin_list_payments(
    request: Request,
    invoice_type: Optional[str] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_invoice_payments(tenant_db, invoice_type=invoice_type)


@app.post("/api/admin/payments", status_code=201)
def admin_record_payment(
    payload: InvoicePaymentCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.record_invoice_payment(tenant_db, actor=actor, payload=payload.model_dump())


@app.patch("/api/admin/payments/{payment_id}/decision")
def admin_confirm_payment(
    payment_id: str,
    payload: PaymentDecisionRequest,
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.confirm_invoice_payment(tenant_db, payment_id=payment_id, decision=payload.decision)


# ---------------------------------------------------------------------------
# Client Portal Endpoints (/api/client/* — Role: client_who ONLY)
# Strictly HTTP 403 on subcontractor rates, subcontractor invoices, and margins.
# ---------------------------------------------------------------------------

@app.get("/api/client/lta-rates")
def client_lta_rates(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("client_who")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_lta_rates(tenant_db)


@app.get("/api/client/facilities")
def client_facilities(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("client_who")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_facilities(tenant_db, include_lta_rates=True)


@app.get("/api/client/deliveries")
def client_deliveries(
    request: Request,
    facility_id: Optional[int] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    _actor: dict[str, Any] = Depends(require_roles("client_who")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_deliveries(
        tenant_db,
        facility_id=facility_id,
        start_date=start_date.isoformat() if start_date else None,
        end_date=end_date.isoformat() if end_date else None,
    )


@app.patch("/api/client/deliveries/{delivery_id}/verify")
def client_verify_delivery(
    delivery_id: int,
    payload: DeliveryVerifyRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("client_who")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.verify_delivery(
        tenant_db, actor=actor, delivery_id=delivery_id, status=payload.status, remarks=payload.remarks
    )


@app.get("/api/client/invoices")
def client_invoices(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("client_who")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_client_invoices(tenant_db)


@app.post("/api/client/payments", status_code=201)
def client_submit_payment(
    payload: InvoicePaymentCreateRequest,
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("client_who")),
):
    _, tenant_db = require_tenant_context(request)
    data = payload.model_dump()
    data["auto_confirm"] = False
    return svc.record_invoice_payment(tenant_db, actor=actor, payload=data)


@app.get("/api/client/payments")
def client_list_payments(
    request: Request,
    _actor: dict[str, Any] = Depends(require_roles("client_who")),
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
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_facilities(tenant_db, include_lta_rates=False, subcontractor_id=actor["sub"])


@app.get("/api/subcontractor/rates")
def subcontractor_own_rates(
    request: Request,
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractor_rates(tenant_db, subcontractor_id=actor["sub"])


@app.get("/api/subcontractor/deliveries")
def subcontractor_deliveries(
    request: Request,
    facility_id: Optional[int] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_deliveries(
        tenant_db,
        facility_id=facility_id,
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
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    _, tenant_db = require_tenant_context(request)
    return svc.list_subcontractor_invoices(tenant_db, subcontractor_id=actor["sub"])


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
# Phase 4: Role-Isolated Excel Round-Trip Endpoints (openpyxl)
# ---------------------------------------------------------------------------

XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@app.get("/api/admin/excel/export")
def admin_excel_export(
    request: Request,
    template: str = Query("who_client", pattern="^(who_client|subcontractor)$"),
    year: int = Query(2026, ge=2024, le=2035),
    _actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    tenant, tenant_db = require_tenant_context(request)
    if template == "subcontractor":
        filename, payload = excel_svc.export_subcontractor_workbook(tenant_db, tenant, year=year)
    else:
        filename, payload = excel_svc.export_who_client_workbook(
            tenant_db, tenant, include_margins=True, year=year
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
    actor: dict[str, Any] = Depends(require_roles("wac_admin")),
):
    _, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    return excel_svc.import_deliveries_workbook(
        tenant_db, actor=actor, content=content, filename=file.filename or "upload.xlsx"
    )


@app.get("/api/client/excel/export")
def client_excel_export(
    request: Request,
    year: int = Query(2026, ge=2024, le=2035),
    _actor: dict[str, Any] = Depends(require_roles("client_who")),
):
    """Client export strictly excludes subcontractor costs and gross margins."""
    tenant, tenant_db = require_tenant_context(request)
    filename, payload = excel_svc.export_who_client_workbook(
        tenant_db, tenant, include_margins=False, year=year
    )
    return Response(
        content=payload,
        media_type=XLSX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/subcontractor/excel/export")
def subcontractor_excel_export(
    request: Request,
    year: int = Query(2026, ge=2024, le=2035),
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    """Subcontractor export strictly excludes LTA rates, client invoices, and margins."""
    tenant, tenant_db = require_tenant_context(request)
    filename, payload = excel_svc.export_subcontractor_workbook(
        tenant_db, tenant, subcontractor_id=actor["sub"], year=year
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
    actor: dict[str, Any] = Depends(require_roles("subcontractor")),
):
    """Subcontractor import only allows assigned facilities (HTTP 403 otherwise)."""
    _, tenant_db = require_tenant_context(request)
    content = await file.read(excel_svc.MAX_XLSX_UPLOAD_BYTES + 1)
    return excel_svc.import_deliveries_workbook(
        tenant_db, actor=actor, content=content, filename=file.filename or "upload.xlsx"
    )

