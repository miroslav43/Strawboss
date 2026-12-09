# Note de securitate pe VM (F23, F24) — starea de la 2026-12-09 și deciziile rămase

Documentul descrie ce s-a constatat citind VM-ul read-only și ce rămâne de decis sau de făcut de către om.
Nu se rotește și nu se schimbă nimic automat.

## 1. Izolarea de vecini (F23)

StrawBoss își definește serviciile DOAR pe overlay-ul `strawboss-net` (`docker-stack.yml`); nginx e pe `strawboss-net`
și pe bridge-ul `strawboss_default`. Problema nu e în fișierele StrawBoss, ci în ce mai stă PE aceleași rețele
(`docker ps --format '{{.Names}} {{.Networks}}'`, 2026-12-09):

| Rețea | Alți ocupanți decât StrawBoss | Consecință |
|---|---|---|
| `strawboss-net` (overlay) | `administrativo_*` (web x2, staging, stare), `umami_umami`, `umami_umami-db` (Postgres) | Orice container de acolo ajunge la `redis:6379` și `strawboss-backend:3001` (rețelele Docker nu filtrează intern). Redis are parolă, dar parola stă în `.env`, iar backend-ul nu are altă protecție decât JWT. |
| `strawboss_default` (bridge) | `aloiscare-web`, `seo-geo-panou`, `portfolio-web`, `solemtrix-web`, `serafullautonoma-*`, `n8n`, `certbot` | Un container compromis din oricare dintre ele vede nginx și pe celelalte (mulți sunt expuși doar pe `127.0.0.1`, dar în rețea sunt deschiși). |

Recomandare (de făcut pe stack-urile vecinilor, care nu sunt în acest repo):

1. Creează câte un overlay per vecin (`docker network create --driver overlay --attachable administrativo-net`, `umami-net`),
   mută serviciile lor acolo și atașează DOAR nginx la ele (`docker network connect`, apoi în `docker-compose.yml` la `networks:`
   ca `external: true`, ca pentru `strawboss-net`). Numele de serviciu pe care le rezolvă nginx (`administrativo-web`, `stare`, `umami`)
   rămân aceleași, deci vhost-urile din `conf.d` nu se schimbă.
2. Lasă pe `strawboss-net` doar `strawboss-backend`, `strawboss-admin`, `redis` și nginx.
3. Pe `strawboss_default` ține doar ce trebuie să fie vizibil de nginx pe nume; nu pune `n8n` acolo dacă nginx îl proxiază prin `127.0.0.1`.

Nu am mutat nimic: mutarea unui serviciu Swarm între rețele îl repornește, iar stack-urile vecinilor nu sunt ale noastre.

## 2. Ce poate citi `.env` (F24)

- **`n8n` montează TOT repo-ul StrawBoss** (`/srv/apps/Strawboss -> /data/strawboss`, read-only). Imaginea n8n rulează ca utilizatorul `node`,
  uid 1000 — același uid ca `miro`, proprietarul `.env`. **`chmod 600` pe `.env` NU oprește n8n**: pentru kernel, procesul
  din container E `miro`. Același lucru pentru `uploads/` și pentru service-account. Remediere reală: scoate montarea (sau montează doar
  subdirectorul de care are nevoie un workflow, ex. `/srv/apps/Strawboss/logs`) în stack-ul/compose-ul n8n.
- Grupul `docker`: `miro`, `prazvan`. Accesul la socket-ul Docker = root pe VM. Revizuiește dacă `prazvan` are nevoie; dacă da, e o decizie
  de încredere, nu de configurare.
- Fișiere: `.env` e `rw-rwxr--+` (ACL cu `user:miro:rwx`, citibil de oricine — `other::r--`), service-account-ul e `root:root 664`.
  `scripts/ops/harden-perms.sh --apply` le aduce la 600 (fără ACL) și la `100:101` mod 0400 (uid-ul `appuser` din imagine; verificat).
  Efectul asupra containerelor: backend-ul citește service-account-ul ca owner (nicio schimbare funcțională); `.env` nu e montat
  în niciun container StrawBoss, doar citit de `docker stack deploy` (rulat de `miro`).
- Scripturile care rulează ca root din systemd (`strawboss-backup.sh`, `strawboss-restore-test.sh`, plus `scripts/ops/_ops-lib.sh` și
  `scripts/_pg-url.sh` pe care le încarcă) NU mai rulează din repo, care e al lui `miro` (și montat în `n8n` cu același uid 1000): cine ar
  putea scrie în ele ar deveni root la următoarea rulare. `./strawboss.sh ops:install-timers backup` instalează o copie `root:root` 0755 în
  `/usr/local/lib/strawboss/` și unitățile fac `ExecStart` de acolo. Costul: după orice modificare a acelor scripturi, rulează din nou
  `ops:install-timers backup` (altfel timerul folosește versiunea veche). Rămâne deschis doar `sudo ./scripts/ops/harden-perms.sh --apply`
  (și restul comenzilor rulate manual cu `sudo` din repo): le rulează `miro` cu bună știință, nu o unitate care pornește singură.

## 3. Swarm expune porturile de control pe toate interfețele

`ss -ltn` arată `*:2377` (management Swarm) și `*:7946` (gossip). Un singur nod nu are nevoie de ele din afară. Protejate de TLS reciproc,
dar nu trebuie expuse.
Verifică firewall-ul (`sudo ufw status verbose` / `sudo iptables -S DOCKER-USER`) și blochează 2377/tcp, 7946/tcp+udp, 4789/udp din exterior;
sau re-inițializează Swarm cu `--listen-addr 127.0.0.1:2377 --advertise-addr 127.0.0.1`. Nu am schimbat nimic (afectează toate stack-urile de pe VM).

## 4. Rotirea cheilor după incidentul cu minerul — DECIZIA TA

Contextul: pe VM a rulat un miner. Orice secret aflat pe disc sau în memoria unui proces compromis trebuie considerat citit.
Nu am rotit nimic. Mai jos: ce se rotește, ce rupe rotirea și cu ce efort.

| Secret | Unde stă | Efect rotire | Observații |
|---|---|---|---|
| Parola DB (`DATABASE_URL`) | `.env`, env-ul backend | zero downtime dacă schimbi parola în Supabase și redeployezi imediat | Backend-ul rulează ca `postgres` (BYPASSRLS): cea mai valoroasă cheie. Se rotește din Supabase (Database > Settings), apoi `.env` + `./strawboss.sh prod`. Scripturile `db:*` și monitorul folosesc aceeași variabilă. |
| `SUPABASE_SERVICE_ROLE_KEY` | `.env`, env-ul backend | rotirea cere regenerarea cheilor JWT din Supabase | Rotește odată cu `SUPABASE_JWT_SECRET`: schimbarea secretului JWT **invalidează toate sesiunile și anon key-ul** (telefoanele, adminul — toți se reconectează; anon key e copt în admin și în APK-ul mobil → rebuild admin + build mobil nou). De aceea e decizie separată. |
| `SUPABASE_JWT_SECRET` | `.env`; derivă și cheia de semnare a URL-urilor de upload (până la B2) | vezi mai sus; URL-urile de upload semnate deja emise devin invalide (viață scurtă) | Dacă se introduce `UPLOADS_SIGNING_KEY` (B2), upload-urile se despart de JWT. |
| `RESEND_API_KEY` | `.env`, env-ul backend, monitor, backup | zero downtime | Se regenerează în Resend; un singur loc de actualizat (`.env`) + redeploy. Alertele monitorului folosesc aceeași cheie. |
| Service-account Firebase (FCM) | fișier pe disc, montat în backend | zero downtime | Cheie nouă din consola Firebase, înlocuiești fișierul (păstrând `100:101`/0400), redeploy backend. Vechea cheie se revocă în consolă. |
| `REDIS_PASSWORD` | `.env`, stack | repornește Redis + backend | Fără `changeme`: variabila TREBUIE setată în `.env` (default-ul din stack e `changeme`). Cozile persistă în `dump.rdb`. |
| Parola `restic` | fișier root, în afara repo-ului | nu există încă | Se creează la prima configurare a backup-ului. |
| Cheia de semnare OTA (`debug.keystore`) | `apps/mobile/android/app/` | **NU o rota**: telefoanele din flotă nu mai acceptă update-uri | E salvată în backup; păstreaz-o. |
| Tokenuri de dispozitive / PIN-uri | DB | nu e cazul acestui incident | PIN-urile nu se rotesc (decizie F12). |

Ordinea minimă de recomandat, dacă alegi să rotești: (1) parola DB; (2) `RESEND_API_KEY`; (3) service-account FCM; (4) `REDIS_PASSWORD`.
Cheile JWT/service-role (5) doar într-o fereastră planificată, împreună cu un build nou de admin și mobil.

Dacă nu rotești nimic: monitorul și backup-ul sunt instalabile fără rotire, dar pe o mașină unde un miner a rulat,
cel puțin parola DB și cheia Resend merită rotite.

## 5. Ce NU face acest pachet

- Nu schimbă rețelele vecinilor, montările n8n, firewall-ul sau grupul `docker`.
- Nu rotește chei, nu atinge `.env` în afara scripturilor opționale cu `--apply`.
- Nu pune `live-restore` (incompatibil cu Swarm).
- Jurnalul de eroare nginx (`error_log`) nu se poate cenzura: URL-urile de upload semnate pot apărea acolo în cazuri de eroare
  (`request: "GET ... ?sig=..."`). Jurnalul de acces nu le mai conține (formatul `sb_noquery`).
