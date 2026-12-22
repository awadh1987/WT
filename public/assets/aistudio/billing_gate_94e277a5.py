from fastapi import Request, HTTPException

READ_ONLY_METHODS = {"GET", "HEAD", "OPTIONS"}
EXEMPT_PREFIXES = ("/health", "/api/public/", "/api/auth/", "/api/billing/")

def enforce_billing_gate(tenant: dict, request: Request):
    """
    Enforces subscription billing gate per tenant.
    If tenant subscription_status is 'suspended', block all operational mutations with HTTP 402.
    """
    path = request.url.path
    if request.method in READ_ONLY_METHODS or path.startswith(EXEMPT_PREFIXES):
        return
    status = (tenant.get("subscription_status") or "active").lower()
    if status == "suspended":
        raise HTTPException(
            status_code=402,
            detail="Subscription suspended. Please settle your invoice in the Billing portal to resume write operations.",
        )
