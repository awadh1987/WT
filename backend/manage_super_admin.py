"""
Safe Platform Super Admin Provisioning & Password Rotation CLI.
Creates or rotates a `super_admin` record inside `wac_platform_master.super_admins`
using salted stdlib `scrypt` hashing (`hash_password_scrypt`).
Never hardcodes default credentials.
"""

from __future__ import annotations

import argparse
import os
import re
import secrets
import string
import sys
from pathlib import Path

from tenant_manager import tenant_manager
from tenant_provisioner import EMAIL_PATTERN, hash_password_scrypt


def generate_strong_password(length: int = 24) -> str:
    alphabet_upper = string.ascii_uppercase
    alphabet_lower = string.ascii_lowercase
    alphabet_digits = string.digits
    alphabet_symbols = "!@#$%^&*-_=+"
    all_chars = alphabet_upper + alphabet_lower + alphabet_digits + alphabet_symbols

    # Guarantee every character class is represented
    chars = [
        secrets.choice(alphabet_upper),
        secrets.choice(alphabet_lower),
        secrets.choice(alphabet_digits),
        secrets.choice(alphabet_symbols),
    ] + [secrets.choice(all_chars) for _ in range(max(12, length) - 4)]

    # Fisher-Yates shuffle with CSPRNG
    for i in range(len(chars) - 1, 0, -1):
        j = secrets.randbelow(i + 1)
        chars[i], chars[j] = chars[j], chars[i]
    return "".join(chars)


def validate_strong_password(password: str) -> None:
    if (
        len(password) < 12
        or not re.search(r"[A-Z]", password)
        or not re.search(r"[a-z]", password)
        or not re.search(r"\d", password)
        or not re.search(r"[^A-Za-z0-9]", password)
    ):
        raise ValueError(
            "Super Admin password must be at least 12 characters with uppercase, lowercase, digit, and symbol."
        )


def upsert_super_admin(
    *,
    email: str,
    full_name: str,
    password: str,
    is_active: bool = True,
) -> dict[str, str]:
    clean_email = email.strip().lower()
    if not EMAIL_PATTERN.match(clean_email):
        raise ValueError(f"Invalid email address: {clean_email}")
    validate_strong_password(password)

    pw_hash = hash_password_scrypt(password)
    master_db = tenant_manager.get_master_db()
    try:
        existing = master_db.fetch_one(
            "SELECT id, email FROM super_admins WHERE lower(email) = :email",
            {"email": clean_email},
        )
        if existing:
            master_db.execute(
                """
                UPDATE super_admins
                SET password_hash = :pw_hash,
                    full_name = :full_name,
                    is_active = :is_active
                WHERE id = :id
                """,
                {
                    "pw_hash": pw_hash,
                    "full_name": full_name.strip() or "Platform Super Admin",
                    "is_active": bool(is_active),
                    "id": str(existing["id"]),
                },
            )
            master_db.commit()
            return {"action": "rotated", "id": str(existing["id"]), "email": clean_email}

        row = master_db.fetch_one(
            """
            INSERT INTO super_admins (email, password_hash, full_name, is_active)
            VALUES (:email, :pw_hash, :full_name, :is_active)
            RETURNING id, email
            """,
            {
                "email": clean_email,
                "pw_hash": pw_hash,
                "full_name": full_name.strip() or "Platform Super Admin",
                "is_active": bool(is_active),
            },
        )
        master_db.commit()
        return {"action": "created", "id": str(row["id"]) if row else "", "email": clean_email}
    finally:
        master_db.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Create or rotate a WTS Platform Super Admin account.")
    parser.add_argument("--email", required=True, help="Super admin email address")
    parser.add_argument("--full-name", default="WTS Platform Super Admin", help="Display name")
    parser.add_argument("--generate", action="store_true", help="Generate a strong 24-char CSPRNG password")
    parser.add_argument(
        "--output-file",
        default="",
        help="Write credentials to a mode-0600 file instead of printing the password to stdout",
    )
    args = parser.parse_args()

    if args.generate:
        password = generate_strong_password(24)
    else:
        password = os.getenv("SUPER_ADMIN_PASSWORD", "")
        if not password:
            print("Provide --generate or set SUPER_ADMIN_PASSWORD in the environment.", file=sys.stderr)
            return 2

    result = upsert_super_admin(
        email=args.email,
        full_name=args.full_name,
        password=password,
        is_active=True,
    )

    if args.output_file:
        out_path = Path(args.output_file)
        fd = os.open(str(out_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(f"SUPER_ADMIN_EMAIL={result['email']}\n")
            fh.write(f"SUPER_ADMIN_PASSWORD={password}\n")
        os.chmod(out_path, 0o600)
        print(
            f"Super admin {result['action']}: email={result['email']} id={result['id']} "
            f"(credentials written securely to {out_path} with mode 0600)"
        )
    else:
        print(f"Super admin {result['action']}: email={result['email']} id={result['id']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
