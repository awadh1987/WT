# Deployment Guide — Multi-Tenant Water Trucking SaaS ERP

## 1. Wildcard DNS & TLS Prerequisites
Create DNS `A` (or `AAAA`) records pointing to your host IP:
- `wts-ye.online` / `www.wts-ye.online` → `<SERVER_IP>` (Neutral SaaS apex landing & vendor self-registration intake)
- `vendor.wts-ye.online` / `*.vendor.wts-ye.online` → `<SERVER_IP>` (Generic Prime Vendor Control Plane routing)
- `*.wts-ye.online` → `<SERVER_IP>` (Isolated vendor tenant hosts `<slug>.wts-ye.online` & invite-only party subdomains: `c-<party>.<slug>.wts-ye.online`, `s-<party>.<slug>.wts-ye.online`, `src-<party>.<slug>.wts-ye.online`, `b-<party>.<slug>.wts-ye.online`)

For wildcard HTTPS with Let's Encrypt (DNS-01):
```bash
certbot certonly --manual --preferred-challenges dns \
  -d wts-ye.online -d '*.wts-ye.online' -d '*.vendor.wts-ye.online'
```
Then uncomment the `listen 443 ssl http2;` block in `deploy/nginx.conf` and mount `/etc/letsencrypt:/etc/letsencrypt:ro` into the `nginx` service in `docker-compose.yml`.

## 2. Environment Configuration
Copy `.env.example` to `.env` and populate secrets (never commit `.env`):
```bash
cp .env.example .env
# Set strong POSTGRES_PASSWORD, DEFAULT_TENANT_ADMIN_PASSWORD, and JWT_SECRET_KEY
```

## 3. Boot Stack & Provision Isolated Tenant Databases
```bash
docker compose up -d --build
```

Provision isolated vendor tenant databases using any validated `<slug>`:
```bash
docker compose exec backend python tenant_provisioner.py \
  <vendor-slug> "Vendor Legal Name" <vendor-slug>.wts-ye.online

docker compose exec backend python tenant_provisioner.py \
  demo "Demo Coastal Water Services" demo.wts-ye.online
```

Each tenant receives its own dedicated PostgreSQL database (`tenant_<slug>`) with strict host-bound sessions and zero shared operational tables.

## 4. Verify Isolation, Billing Gate & Excel Round-Trip
- **Public Branding Isolation:**
  - `curl -H "Host: <vendor-slug>.wts-ye.online" http://localhost/api/public/tenant-info`
  - `curl -H "Host: demo.wts-ye.online" http://localhost/api/public/tenant-info`
- **Excel Round-Trip Endpoints (`openpyxl`):**
  - Vendor Admin: `GET /api/admin/excel/export` and `POST /api/admin/excel/import`
  - Client: `GET /api/client/excel/export` (strictly omits subcontractor rates and gross margins)
  - Subcontractor: `GET /api/subcontractor/excel/export` and `POST /api/subcontractor/excel/import` (strictly scoped to assigned facilities; zero LTA rates or client invoices)
- **Automated Verification Suites:**
  ```bash
  python3 -m unittest discover -s backend/tests -v
  npx --yes tsx --test src/data/phase1Schema.test.ts src/utils/*.test.ts
  ```
