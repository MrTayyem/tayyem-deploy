#!/usr/bin/env python3
"""Tayyem Deploy: applies the panel's wanted domains to this server's Nginx.

The panel (in its container) writes desired.json. This runs on the server as root, started by
systemd when that file changes and every 10 minutes. For each domain it writes one site file into
/etc/nginx/tayyem-deploy/ (and nowhere else), gets a Let's Encrypt certificate with certbot's
webroot method, and reloads Nginx only after `nginx -t` passes. If the test fails, the previous
files are put back, so a problem here can never take down the server's other sites.

It never takes a domain that another Nginx site on this server already serves.
"""

import datetime
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

DATA = "/var/lib/tayyem-deploy"
DESIRED = f"{DATA}/panel/nginx/desired.json"
STATUS = f"{DATA}/panel/nginx/status.json"
STATE = f"{DATA}/nginx-state.json"
# Outside DATA on purpose: Nginx's workers (www-data) must be able to read the challenge files,
# and DATA is readable by root only.
ACME = "/var/www/tayyem-deploy-acme"
SITES = "/etc/nginx/tayyem-deploy"
ENV_FILE = "/opt/tayyem-deploy/install.env"
LOCK = "/run/tdp-nginx-sync.lock"
LIVE = "/etc/letsencrypt/live"

HOST_RE = re.compile(r"^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
EMAIL_RE = re.compile(r"^[^@\s;{}'\"]+@[^@\s;{}'\"]+\.[^@\s;{}'\"]+$")
RETRY_AFTER = datetime.timedelta(minutes=30)  # Let's Encrypt allows 5 failures per hour per name


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def run(args, **kw):
    return subprocess.run(args, capture_output=True, text=True, **kw)


def read_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def router_port():
    port = "8480"
    try:
        for line in open(ENV_FILE):
            if line.startswith("TDP_ROUTER_PORT="):
                port = line.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    if not port.isdigit():
        sys.exit(f"Bad TDP_ROUTER_PORT in {ENV_FILE}")
    return port


def nginx_features():
    out = run(["nginx", "-v"]).stderr
    m = re.search(r"nginx/(\d+)\.(\d+)\.(\d+)", out)
    version = tuple(int(x) for x in m.groups()) if m else (1, 18, 0)
    listening = run(["ss", "-ltnH"]).stdout
    return {
        # "http2 on;" exists since 1.25.1; older versions take it on the listen line.
        "http2_directive": version >= (1, 25, 1),
        "ipv6": "[::]:80" in listening or "[::]:443" in listening,
    }


def names_served_elsewhere():
    """server_name values in Nginx files outside our folder, so we never take someone else's domain."""
    dump = run(["nginx", "-T"])
    taken = {}
    current = None
    for line in dump.stdout.splitlines():
        m = re.match(r"# configuration file (.+):$", line)
        if m:
            current = m.group(1)
            continue
        if current is None or current.startswith(SITES + "/"):
            continue
        code = line.split("#", 1)[0]
        for m in re.finditer(r"\bserver_name\s+([^;]+);", code):
            for name in m.group(1).split():
                taken.setdefault(name.lower(), current)
    return taken


def cert_paths(host):
    base = f"{LIVE}/tdp-{host}"
    return f"{base}/fullchain.pem", f"{base}/privkey.pem"


def cert_expiry(host):
    full, _ = cert_paths(host)
    if not os.path.exists(full):
        return None
    out = run(["openssl", "x509", "-enddate", "-noout", "-in", full]).stdout
    m = re.search(r"notAfter=(.+)", out)
    if not m:
        return None
    try:
        when = datetime.datetime.strptime(m.group(1).strip(), "%b %d %H:%M:%S %Y %Z").replace(tzinfo=datetime.timezone.utc)
    except ValueError:
        return None
    return when


def site_file(host, panel, port, feats, with_cert):
    v6_80 = "    listen [::]:80;\n" if feats["ipv6"] else ""
    head = f"# Managed by Tayyem Deploy (tdp-nginx-sync). Changes here are overwritten.\n"
    http = (
        f"server {{\n"
        f"    listen 80;\n{v6_80}"
        f"    server_name {host};\n"
        f"    location ^~ /.well-known/acme-challenge/ {{ root {ACME}; default_type text/plain; }}\n"
    )
    if not with_cert:
        return head + http + (
            f"    location / {{ default_type text/plain; return 503 \"{host} is getting its HTTPS certificate. Try again in a minute.\\n\"; }}\n"
            f"}}\n"
        )
    full, key = cert_paths(host)
    if feats["http2_directive"]:
        listen = "    listen 443 ssl;\n" + ("    listen [::]:443 ssl;\n" if feats["ipv6"] else "") + "    http2 on;\n"
    else:
        listen = "    listen 443 ssl http2;\n" + ("    listen [::]:443 ssl http2;\n" if feats["ipv6"] else "")
    streaming = "        proxy_buffering off;\n        proxy_request_buffering off;\n" if panel else ""
    return head + http + (
        f"    location / {{ return 301 https://$host$request_uri; }}\n"
        f"}}\n\n"
        f"server {{\n{listen}"
        f"    server_name {host};\n"
        f"    ssl_certificate {full};\n"
        f"    ssl_certificate_key {key};\n"
        f"    client_max_body_size 300m;\n\n"
        f"    location / {{\n"
        f"        proxy_pass http://127.0.0.1:{port};\n"
        f"        proxy_http_version 1.1;\n"
        f"        proxy_set_header Host $host;\n"
        f"        proxy_set_header X-Real-IP $remote_addr;\n"
        f"        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n"
        f"        proxy_set_header X-Forwarded-Proto https;\n"
        f"        proxy_set_header Upgrade $http_upgrade;\n"
        f"        proxy_set_header Connection $tdp_connection_upgrade;\n"
        f"        proxy_read_timeout 300s;\n"
        f"        proxy_send_timeout 300s;\n{streaming}"
        f"    }}\n"
        f"}}\n"
    )


def apply_sites(files):
    """Replaces our folder with `files`, keeps it only if `nginx -t` passes. Returns an error or None."""
    current = {}
    if os.path.isdir(SITES):
        for name in os.listdir(SITES):
            with open(os.path.join(SITES, name)) as f:
                current[name] = f.read()
    if current == files:
        return None
    backup = tempfile.mkdtemp(prefix="tdp-nginx-backup-")
    if os.path.isdir(SITES):
        shutil.copytree(SITES, backup, dirs_exist_ok=True)
    os.makedirs(SITES, exist_ok=True)
    for name in os.listdir(SITES):
        os.remove(os.path.join(SITES, name))
    for name, text in files.items():
        with open(os.path.join(SITES, name), "w") as f:
            f.write(text)
    test = run(["nginx", "-t"])
    if test.returncode != 0:
        for name in os.listdir(SITES):
            os.remove(os.path.join(SITES, name))
        for name in os.listdir(backup):
            shutil.copy2(os.path.join(backup, name), os.path.join(SITES, name))
        shutil.rmtree(backup, ignore_errors=True)
        lines = [l for l in test.stderr.splitlines() if "emerg" in l or "error" in l] or test.stderr.splitlines()
        return "Nginx rejected the new sites, so nothing changed: " + " ".join(lines[-2:])
    shutil.rmtree(backup, ignore_errors=True)
    reload = run(["systemctl", "reload", "nginx"])
    if reload.returncode != 0:
        return "Nginx didn't reload: " + reload.stderr.strip()[-300:]
    return None


def get_certificate(host, email):
    args = [
        "certbot", "certonly", "--webroot", "-w", ACME, "-d", host, "--cert-name", f"tdp-{host}",
        "--non-interactive", "--agree-tos", "--keep-until-expiring",
        "--deploy-hook", "systemctl reload nginx",
    ]
    args += ["-m", email] if email else ["--register-unsafely-without-email"]
    res = run(args, timeout=300)
    if res.returncode == 0:
        return None
    text = (res.stdout + "\n" + res.stderr).strip().splitlines()
    detail = next((l.split("Detail:", 1)[1].strip() for l in text if "Detail:" in l), None)
    detail = detail or next((l.strip() for l in text if "Type:" in l), None) or "see /var/log/letsencrypt/letsencrypt.log"
    return f"Let's Encrypt couldn't issue the certificate ({detail}). Check that the address points at this server; it's tried again in 30 minutes."


def remove_old_certificates(wanted):
    if not os.path.isdir(LIVE):
        return
    for name in os.listdir(LIVE):
        if name.startswith("tdp-") and name[4:] not in wanted:
            run(["certbot", "delete", "--cert-name", name, "--non-interactive"])


def main():
    os.makedirs(ACME, mode=0o755, exist_ok=True)
    os.chmod(ACME, 0o755)
    lock = open(LOCK, "w")
    fcntl.flock(lock, fcntl.LOCK_EX)

    desired = read_json(DESIRED, None)
    if desired is None:
        return
    state = read_json(STATE, {"failedAt": {}})
    port = router_port()
    feats = nginx_features()
    email = desired.get("email") if isinstance(desired.get("email"), str) and EMAIL_RE.match(desired["email"]) else None

    status = {"updatedAt": now().isoformat(), "ok": True, "domains": {}}
    wanted = {}
    taken = names_served_elsewhere()
    for d in desired.get("domains", []):
        host = str(d.get("host", "")).lower()
        if not HOST_RE.match(host):
            status["domains"][host or "?"] = {"state": "error", "message": "Not a valid domain name."}
            continue
        if host in taken:
            status["domains"][host] = {"state": "error", "message": f"Another Nginx site on this server already uses it ({taken[host]}). Tayyem Deploy left it alone."}
            continue
        wanted[host] = bool(d.get("panel"))

    def files_now():
        return {f"{h}.conf": site_file(h, panel, port, feats, os.path.exists(cert_paths(h)[0])) for h, panel in wanted.items()}

    # 1. Sites for every domain: full HTTPS where a certificate exists, the challenge page otherwise.
    err = apply_sites(files_now())
    if err:
        status.update(ok=False, error=err)

    # 2. Certificates for new domains (the challenge is served by the sites from step 1).
    issued = False
    if not err:
        for host in wanted:
            if os.path.exists(cert_paths(host)[0]):
                continue
            failed = state["failedAt"].get(host)
            if failed and now() - datetime.datetime.fromisoformat(failed) < RETRY_AFTER:
                status["domains"][host] = {"state": "error", "message": state.get("lastError", {}).get(host, "Waiting to try again.")}
                continue
            problem = get_certificate(host, email)
            if problem:
                state["failedAt"][host] = now().isoformat()
                state.setdefault("lastError", {})[host] = problem
                status["domains"][host] = {"state": "error", "message": problem}
            else:
                state["failedAt"].pop(host, None)
                state.get("lastError", {}).pop(host, None)
                issued = True

    # 3. Switch the newly certified domains to HTTPS.
    if issued:
        err = apply_sites(files_now())
        if err:
            status.update(ok=False, error=err)

    for host in wanted:
        if host in status["domains"]:
            continue
        expires = cert_expiry(host)
        if expires:
            status["domains"][host] = {"state": "active", "certExpires": expires.isoformat()}
        else:
            status["domains"][host] = {"state": "pending", "message": "Waiting for the certificate."}

    remove_old_certificates(set(wanted))
    state["failedAt"] = {h: t for h, t in state["failedAt"].items() if h in wanted}
    write_json(STATE, state)
    write_json(STATUS, status)
    if "--print" in sys.argv:
        for host, d in sorted(status["domains"].items()):
            print(f"  {host}: {d['state']}" + (f" ({d['message']})" if d.get("message") else ""))
        if status.get("error"):
            print(f"  Problem: {status['error']}")


if __name__ == "__main__":
    main()
