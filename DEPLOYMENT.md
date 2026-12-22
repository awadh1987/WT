# Deployment Guide — Multi-Tenant Water Trucking SaaS ERP

## 1. Wildcard DNS & TLS Prerequisites
Create two DNS `A` (or `AAAA`) records pointing to your host IP:
- `water-erp.online` → `<SERVER_IP>` (SaaS Platform root host, pricing, onboarding)
- `*.water-erp.online` → `<SERVER_IP>` (Subdomain-isolated tenant portals, e.g. `wac-ye.water-erp.online`)

For wildcard HTTPS with Let's Encrypt (DNS-01):
```bash
certbot certonly --manual --preferred-challenges dns \
  -d water-erp.online -d '*.water-erp.online'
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

Provision the primary WAC Yemen tenant and a second isolated tenant:
```bash
docker compose exec backend python tenant_provisioner.py \
  wac-ye "Alwehda Alarabia Oil Services Co Ltd" wac-ye.water-erp.online

docker compose exec backend python tenant_provisioner.py \
  demo "Hadramaut Coastal Water Services" demo.water-erp.online
```

Each tenant receives its own dedicated PostgreSQL database (`tenant_wac_ye`, `tenant_demo`) seeded with all 28 locked UNICEF/WHO LTA destinations (`LRPS-9176019`, valid until `2028-06-20`).

## 4. Verify Isolation, Billing Gate & Excel Round-Trip
- **Public Branding Isolation:**
  - `curl -H "Host: wac-ye.water-erp.online" http://localhost/api/public/tenant-info`
  - `curl -H "Host: demo.water-erp.online" http://localhost/api/public/tenant-info`
- **Excel Round-Trip Endpoints (`openpyxl`):**
  - Admin: `GET /api/admin/excel/export?template=who_client|subcontractor` and `POST /api/admin/excel/import`
  - Client: `GET /api/client/excel/export` (strictly omits subcontractor rates and gross margins)
  - Subcontractor: `GET /api/subcontractor/excel/export` and `POST /api/subcontractor/excel/import` (strictly scoped to assigned facilities; zero LTA rates or client invoices)
- **Automated Verification Suites:**
  ```bash
  python3 -m unittest discover -s backend/tests -v
  npx --yes tsx --test src/utils/erpLogic.test.ts src/utils/excelWorkbook.test.ts src/data/phase1Schema.test.ts
  ```
