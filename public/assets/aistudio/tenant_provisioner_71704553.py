import os, sys, psycopg2
from psycopg2.extensions import ISOLATION_LEVEL_AUTOCOMMIT

def provision_tenant_db(slug: str, org_name: str, subdomain: str):
    db_name = f"tenant_{slug.replace('-', '_')}"
    conn = psycopg2.connect(
        host=os.getenv("POSTGRES_HOST", "localhost"),
        port=os.getenv("POSTGRES_PORT", "5432"),
        user=os.getenv("POSTGRES_USER", "wac_admin"),
        password=os.getenv("POSTGRES_PASSWORD", "change_me_in_prod"),
        dbname=os.getenv("MASTER_DB", "wac_platform_master"),
    )
    conn.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
    cur = conn.cursor()

    cur.execute("SELECT 1 FROM pg_database WHERE datname = %s", (db_name,))
    if not cur.fetchone():
        cur.execute(f'CREATE DATABASE "{db_name}"')
        print(f"Created isolated DB: {db_name}")

    cur.execute(
        """INSERT INTO tenants (slug, subdomain, db_name, org_name)
           VALUES (%s, %s, %s, %s) ON CONFLICT (slug) DO NOTHING""",
        (slug, subdomain, db_name, org_name),
    )
    cur.close()
    conn.close()

    # Apply tenant_schema.sql inside the newly created tenant DB
    tconn = psycopg2.connect(
        host=os.getenv("POSTGRES_HOST", "localhost"),
        port=os.getenv("POSTGRES_PORT", "5432"),
        user=os.getenv("POSTGRES_USER", "wac_admin"),
        password=os.getenv("POSTGRES_PASSWORD", "change_me_in_prod"),
        dbname=db_name,
    )
    tconn.autocommit = True
    with open("tenant_schema.sql", "r") as f:
        tconn.cursor().execute(f.read())
    tconn.close()
    print(f"Applied schema to {db_name} successfully.")

if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python tenant_provisioner.py <slug> <org_name> [subdomain]")
        sys.exit(1)
    slug = sys.argv[1]
    org = sys.argv[2]
    sub = sys.argv[3] if len(sys.argv) > 3 else f"{slug}.water-erp.online"
    provision_tenant_db(slug, org, sub)
