# Security and capacity review

## Access boundaries

The server authenticates a session using a random token in an HttpOnly, SameSite cookie. Production uses the Secure and __Host- cookie protections with HTTPS. The database stores token hashes. Passwords use salted scrypt hashes. Email verification sets the initial password through a short lived, single use link. Reset links are also single use. Link tokens are in the URL fragment so browsers do not send them in HTTP requests. The page removes the fragment after reading it.

Every protected request looks up the session and the current user. Sessions are bound to the current password hash and expire after seven days for users and twelve hours for administrators. Password changes and resets revoke sessions. Old sessions from the earlier preview are invalidated by the migration.

Users can access their own saved papers and notes. Database queries use the user ID from the session. The administrator directory requires the current admin role and a session created with a verified time based one time code. It returns account email, role, creation time, and memory preference. The directory never returns passwords, session tokens, authenticator secrets, saved papers, or research notes. Directory reads are recorded in the audit table.

Only a server operator can assign or remove the admin role with the local command. The authenticator secret is encrypted with the server's ADMIN_MFA_KEY. Protect this key separately from database backups. A lost authenticator requires an operator to promote the verified account again and enroll the replacement secret. The application rejects reused codes.

This protects access through the application. Database and infrastructure operators can still access stored records according to their infrastructure permissions. Restrict those permissions, encrypt disks and backups, and review audit records. The audit table is not tamper resistant against a database administrator.

## Request protection

The server checks the canonical Host header on every route. State changes require the configured Origin and JSON content type. Static files come from an explicit allowlist and the application has no endpoint for editing site files or the public origin. The browser receives security headers including a content security policy. Configure DNS, TLS, deployment access, and the edge firewall separately to protect the public domain.

Search runs through a fixed server endpoint. The upstream address and optional key stay on the server. Browser requests and responses remain visible to the person using the browser. No web application can hide the endpoints it calls from that person. No analytics or external font requests are included. Searches are sent to the scholarly index by the server and may be subject to that provider's policies.

## Traffic and overload

The server compresses and caches static assets, limits request bodies, bounds active API requests and password hashing, and limits concurrent upstream searches. Redis shares rate counters, search results, and search locks between replicas. Search results expire after three minutes. A busy service can return 429 or 503 with a retry delay. Redis failures deny API requests rather than skipping the limits. The browser cancels superseded searches.

Production requires PostgreSQL and Redis. Each replica has a bounded database pool. The Compose example provides one database and one cache for setup, with an Nginx proxy and scalable application replicas. It is a starting point for deployment. A public deployment needs an HTTPS edge, trusted client address forwarding, rate limiting and DDoS protection at that edge, database and cache redundancy, backups, monitoring, and alerting. The example proxy only trusts its configured address. Configure the edge and Nginx real IP settings for the actual network before relying on per client limits.

## 10,000 concurrent users

The application is designed to shed excess work and scale across replicas. A capacity of 10,000 simultaneous users has not been measured or guaranteed. Concurrent users, open connections, and requests per second are different quantities. For example, 10,000 active users making one request every ten seconds generate about 1,000 requests per second before static assets and upstream calls.

Measure the intended workload in a staging environment. Include login bursts, search cache misses, reading list writes, slow clients, and failures of PostgreSQL, Redis, and the upstream index. Track latency percentiles, error rates, CPU, memory, open connections, pool waits, and upstream quota use. Increase replicas only within the database connection budget. Use a connection pooler where needed. Set the upstream rate to the quota granted by your provider and tune limits using measurements. Do not expose the deployment until the chosen capacity and recovery targets are met.

## Remaining production work

Use managed secrets and encrypted connections to infrastructure services. Set up centralized monitoring and protected audit retention. Review dependency updates and perform an independent security review before launch. Email delivery and account recovery depend on the configured provider. The SQLite database is for local development and is not automatically migrated into PostgreSQL.

The default limits are starting values. Institutions sharing one public IP may need adjusted limits at the edge and application. Ordinary users do not currently have a second factor. Add it if your threat model requires one.
