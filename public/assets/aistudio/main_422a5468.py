from fastapi import FastAPI, Request, Depends, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import Optional
from datetime import date
from tenant_manager import resolve_slug_from_host, get_tenant_record, require_tenant
from billing_gate import enforce_billing_gate

app = FastAPI(
    title="WAC Multi-Tenant Water Trucking ERP API",
    version="3.0.0",
    description="Isolated PostgreSQL DB per tenant, white-label branding, Client & Subcontractor invoicing, and billing gates."
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

PAYMENT_METHODS = [
    {"code": "bank_transfer", "label": "Bank Transfer"},
    {"code": "kuraimi", "label": "Al-Kuraimi Islamic Microfinance Bank"},
    {"code": "wire_usd", "label": "International Wire (USD)"},
    {"code": "cheque", "label": "Cheque"},
    {"code": "cash", "label": "Cash"},
    {"code": "other", "label": "Other (Specify)"},
]

class BrandingUpdate(BaseModel):
    display_name: str
    logo_url: Optional[str] = None
    favicon_url: Optional[str] = None
    primary_color: str = "#1B54B2"
    secondary_color: str = "#1E8FBC"
    accent_color: str = "#B88B00"
    invoice_prefix_client: str = "INV-CL-"
    invoice_prefix_sub: str = "INV-SUB-"
    footer_text: Optional[str] = None

class InvoiceCreate(BaseModel):
    period_start: date
    period_end: date
    notes: Optional[str] = None

class PaymentCreate(BaseModel):
    invoice_type: str  # 'client' | 'subcontractor'
    invoice_id: str
    amount_usd: float
    payment_method: str
    payment_method_other: Optional[str] = None
    reference_no: Optional[str] = None

@app.get("/health")
def health():
    return {"status": "ok", "version": "3.0.0", "mode": "multi-tenant-isolated-db"}

@app.get("/api/public/tenant-info")
def public_tenant_info(request: Request):
    """White-label tenant branding for subdomain-isolated home landing page."""
    host = request.headers.get("x-forwarded-host") or request.headers.get("host", "")
    slug = resolve_slug_from_host(host)
    if not slug:
        return {"is_platform_root": True, "brand_name": "Water Trucking SaaS ERP", "portals": ["super_admin", "onboarding"]}
    tenant = get_tenant_record(slug)
    if not tenant:
        raise HTTPException(status_code=404, detail="Tenant not found")
    return {
        "is_platform_root": False,
        "slug": tenant["slug"],
        "org_name": tenant["org_name"],
        "logo_url": tenant["logo_url"],
        "favicon_url": tenant.get("favicon_url") or tenant["logo_url"],
        "colors": {
            "primary": tenant["brand_primary"],
            "secondary": tenant["brand_secondary"],
            "accent": tenant["brand_accent"],
        },
        "portals": ["admin", "client", "subcontractor"],
    }

@app.get("/api/billing/payment-methods")
def get_payment_methods():
    return PAYMENT_METHODS

@app.put("/api/admin/branding")
def update_branding(payload: BrandingUpdate, request: Request, tenant: dict = Depends(require_tenant)):
    enforce_billing_gate(tenant, request)
    return {"tenant": tenant["slug"], "updated_branding": payload.dict()}

@app.post("/api/admin/client-invoices")
def create_client_invoice(payload: InvoiceCreate, request: Request, tenant: dict = Depends(require_tenant)):
    enforce_billing_gate(tenant, request)
    return {"tenant": tenant["slug"], "invoice_type": "client", "status": "draft", **payload.dict()}

@app.post("/api/subcontractor/invoices")
def submit_subcontractor_invoice(payload: InvoiceCreate, request: Request, tenant: dict = Depends(require_tenant)):
    enforce_billing_gate(tenant, request)
    return {"tenant": tenant["slug"], "invoice_type": "subcontractor", "status": "submitted", **payload.dict()}

@app.post("/api/payments")
def record_payment(payload: PaymentCreate, request: Request, tenant: dict = Depends(require_tenant)):
    enforce_billing_gate(tenant, request)
    if payload.amount_usd <= 0:
        raise HTTPException(status_code=400, detail="amount_usd must be > 0")
    if payload.payment_method == "other" and not payload.payment_method_other:
        raise HTTPException(status_code=400, detail="Specify payment_method_other when payment_method is 'other'")
    return {"tenant": tenant["slug"], "status": "pending", "payment": payload.dict()}
