# ResearchPilot AI

A research discovery website with private accounts, reading lists, research notes, and an administrator directory. The server handles paper searches and account data. The interface includes light and dark modes.

## Project files

- `index.html`, `styles.css`, `app.js` and `account.js` contain the website.
- `server.js` handles requests and access checks. `security.js` contains password, session and authenticator helpers.
- `store.js` provides SQLite for local use and PostgreSQL for production. `services.js` handles shared rate limits, search caching and upstream requests.
- `manage-admin.js` assigns administrator access from the server console.
- `Dockerfile`, `compose.yaml`, `nginx.conf` and `Caddyfile.example` provide a single server deployment starting point.
- `SECURITY.md` explains access boundaries, capacity planning and remaining production work.

## Run locally on Windows

Install Node.js 24 or newer. Open PowerShell in this folder and run

```powershell
npm.cmd ci
Copy-Item .env.example .env
npm.cmd start
```

Open http://localhost:3000. Keep the terminal open while using the site. If the port is already in use, stop the earlier server or change both `PORT` and `PUBLIC_ORIGIN` in `.env`.

Without email credentials, the local server prints verification and reset links in its terminal. These links are private. Open the verification link to choose a password, then sign in. To send real emails, set `RESEND_API_KEY` and `MAIL_FROM` in `.env` using a verified sender. OpenAlex search requires internet access. Set `OPENALEX_API_KEY` if your provider plan requires it.

## Deploy on a Linux server

This example uses a single Linux server with Docker Compose, an HTTPS domain and Caddy. It is a starting deployment. The configuration has not been load tested for 10,000 simultaneous users.

### 1. Prepare the server and domain

1. Obtain a server and a domain you control. Point the domain's A record, and its AAAA record if applicable, to the server.
2. Install Docker Engine and the Compose plugin using the [Docker installation guide](https://docs.docker.com/engine/install/). Install Caddy using the [Caddy installation guide](https://caddyserver.com/docs/install).
3. Allow inbound TCP ports 80 and 443 to Caddy. Restrict SSH access to trusted operators. Keep PostgreSQL, Redis and port 8080 private.

### 2. Copy the source

Copy the ZIP from your computer to the server. Replace the example user and server name. Run this command on your computer

```powershell
scp ResearchPilot-AI-source.zip user@server:/home/user/
```

On the server, unpack and enter the project folder

```bash
cd /home/user
unzip ResearchPilot-AI-source.zip
cd researchpilot-ai
```

### 3. Configure secrets

Create a private environment file

```bash
umask 077
cp .env.production.example .env.production
chmod 600 .env.production
nano .env.production
```

Replace `https://researchpilot.example` with your real HTTPS origin. Fill in `POSTGRES_PASSWORD` and `REDIS_PASSWORD` with different random hexadecimal values. Fill in `ADMIN_MFA_KEY` with 32 random bytes encoded as 64 hexadecimal characters. Generate each value separately with `openssl rand -hex 32`. Keep the MFA key in a secure backup separate from database backups.

Set `RESEND_API_KEY` and `MAIL_FROM` to your email provider key and verified sender. Quote the sender if it contains spaces. Set `OPENALEX_API_KEY` if needed. Do not commit or share this file.

### 4. Start the services

From the project folder on the server

```bash
sudo docker compose --env-file .env.production config --quiet
sudo docker compose --env-file .env.production up --build -d --scale app=4
sudo docker compose --env-file .env.production ps
```

The proxy listens on 127.0.0.1:8080. Four app replicas are an example starting point. PostgreSQL and Redis remain on the private container network. If startup fails, inspect logs with `sudo docker compose --env-file .env.production logs --tail=100`. Logs can contain sensitive information.

### 5. Configure HTTPS

Use `Caddyfile.example` as the site block in the host's `/etc/caddy/Caddyfile`. Replace `researchpilot.example` with your real domain. Preserve any existing site blocks. For a fresh Caddy installation, the block looks like this

```caddyfile
researchpilot.example {
  reverse_proxy 127.0.0.1:8080
}
```

Validate and reload Caddy

```bash
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
```

Caddy obtains and renews certificates for a public DNS name when DNS and network access are configured. See [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https).

The included Nginx configuration trusts forwarded client addresses only from the example Docker host gateway 172.30.42.1. Confirm the gateway and actual source address on your host. Adjust `set_real_ip_from` in `nginx.conf` if needed and recreate the proxy. Keep the proxy bound to loopback. If you use a CDN or another ingress, configure its trusted addresses in Caddy as well. Never trust arbitrary forwarded headers.

### 6. Verify the deployment

Open your HTTPS domain and search for a paper. Create an account, follow the verification email, sign in, and save a paper. Verify the saved paper appears after signing in again. Check password recovery with your own account.

You can also check service readiness

```bash
curl -fsS https://researchpilot.example/health/ready
```

Replace the example domain in the command. A successful response is `{"ok":true}`.

### 7. Assign an administrator

First create and verify the administrator's account. Confirm the person's identity before granting access. On the server, run

```bash
sudo docker compose --env-file .env.production exec app node manage-admin.js promote admin@example.com
```

Replace the email. Enroll the displayed secret in the administrator's authenticator and keep it private. The administrator signs in with the password and a fresh six digit code. To remove access, run the same command with `demote` in place of `promote`. Role changes revoke sessions.

### 8. Operate and update

Back up PostgreSQL regularly and rehearse restoring it on a separate system. Keep backup files private

```bash
umask 077
sudo docker compose --env-file .env.production exec -T postgres pg_dump -U researchpilot researchpilot > researchpilot-backup.sql
```

For an update, back up first, replace the source with the new release, and rebuild

```bash
sudo docker compose --env-file .env.production up --build -d --scale app=4
sudo docker compose --env-file .env.production ps
```

Preserve `.env.production` and the PostgreSQL volume. The local SQLite database is not automatically migrated to PostgreSQL. For a migration, plan and verify a separate data transfer before switching users.

## Capacity and security

Read [SECURITY.md](SECURITY.md) before public launch. Set up monitoring, protected backups, edge rate limits, DDoS protection, and redundant database and cache services for a production service. Load test the intended workload in staging and tune database connections and upstream quotas. The example does not establish capacity for 10,000 concurrent users.

The browser can see its own requests to the application. The upstream API key and database credentials stay on the server. Policy pages are starter drafts for review. AI summaries and cited Q&A are not yet implemented.

## References

- [Docker Compose in production](https://docs.docker.com/compose/how-tos/production/)
- [Docker Compose installation](https://docs.docker.com/compose/install/)
- [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
