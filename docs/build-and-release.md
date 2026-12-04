# Construcción y publicación de imágenes

Cada chaincode se empaqueta como una imagen Docker independiente usando el `Dockerfile` de `chaincodes/<cc>/`. La imagen contiene el runtime de Fabric y el código del contrato; el peer la lanza como proceso externo.

## Dockerfile

Los cuatro chaincodes usan el mismo `Dockerfile` (solo cambia el contexto de build):

```dockerfile
FROM node:20-alpine
ENV NODE_ENV=production
WORKDIR /chaincode
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY . .
USER node
CMD ["sh", "-c", "exec npm start -- --peer.address \"$CORE_PEER_ADDRESS\" --chaincode-id-name \"$CORE_CHAINCODE_ID_NAME\""]
```

- **Base**: `node:20-alpine`.
- **Dependencias**: solo producción (`fabric-contract-api` y `fabric-shim` ~2.5.0); `test/`, `node_modules`, `coverage`, `*.md` y `.git` se excluyen vía `.dockerignore`.
- **Usuario**: corre como `node` (no root).
- **Arranque**: `fabric-chaincode-node start` con `--peer.address` y `--chaincode-id-name`, tomados de `CORE_PEER_ADDRESS` y `CORE_CHAINCODE_ID_NAME` que inyecta el peer.
- **Contexto de build**: `chaincodes/<cc>` (no la raíz del repo).

## CI: `.github/workflows/ci.yml`

**Disparadores**: cualquier `pull_request` y `push` a `main`.

**Job `unit`** (matriz `[elections, candidates, voters, voting]`, `ubuntu-latest`):

1. `actions/checkout@v4`.
2. `actions/setup-node@v4` con Node 20 y caché npm apuntando a `chaincodes/<cc>/package-lock.json`.
3. `./scripts/sync-common.sh --check` desde la raíz (falla si `util.js`/`test/helpers.js` no coinciden con `common/`).
4. `npm ci` en `chaincodes/<cc>`.
5. `npm test` (`node --test test/*.test.js`).
6. `docker build -t votium-<cc>:ci chaincodes/<cc>` — construye la imagen **sin publicar** (plataforma nativa del runner, `linux/amd64`).

**Job `integration`** (`ubuntu-latest`):

1. `actions/checkout@v4` y Node 20.
2. `npm ci` en cada uno de los cuatro chaincodes.
3. `npm ci` en la raíz (instala `@cloudflare/blindrsa-ts`).
4. `npm run test:integration` (`node --test integration/*.test.mjs`).

## Release: `.github/workflows/release.yml`

**Disparador**: push de un tag que coincida con uno de:

```
elections-v*.*.*
candidates-v*.*.*
voters-v*.*.*
voting-v*.*.*
```

Ejemplo: `git tag voting-v1.0.0 && git push origin voting-v1.0.0`.

**Permisos**: `id-token: write` (OIDC a AWS, sin llaves guardadas) y `contents: read`.
**Concurrencia**: grupo `release-<tag>`, sin cancelación en curso.

**Pasos**:

1. **Checkout** con `fetch-depth: 0`.
2. **Validar que el tag está en `main`**: `git merge-base --is-ancestor "$GITHUB_SHA" origin/main`; si no, aborta.
3. **Interpretar el tag** (`id: meta`): de `voting-v1.0.0` obtiene `chaincode=voting` y `version=v1.0.0`; valida que el chaincode sea uno de los cuatro.
4. **Setup Node 20** con caché npm del chaincode.
5. **Verificar y probar**: `./scripts/sync-common.sh --check`, luego `npm ci && npm test` en el chaincode.
6. **Credenciales AWS por OIDC**: `aws-actions/configure-aws-credentials@v4` con `vars.AWS_ROLE_ARN` y `vars.AWS_REGION`.
7. **Login en ECR**: `aws-actions/amazon-ecr-login@v2`.
8. **Idempotencia**: `aws ecr describe-images` sobre `votium/cc-<chaincode>:<version>`. Si ya existe, marca `exists=true`, emite un warning y **omite** build/push (repositorios inmutables).
9. Si no existe: `docker/setup-qemu-action@v3` (arm64), `docker/setup-buildx-action@v3` y `docker/build-push-action@v6`.
10. **Resumen** en `$GITHUB_STEP_SUMMARY` con imagen, digest y commit.

**Build y push** (solo si la versión no existía):

| Parámetro | Valor |
|---|---|
| Contexto | `chaincodes/<chaincode>` |
| Plataforma | `linux/arm64` |
| `push` | `true` |
| `provenance` / `sbom` | `false` |
| Tag | `<registry>/votium/cc-<chaincode>:<version>` |
| Caché | GitHub Actions (`type=gha`, scope `cc-<chaincode>`) |

Labels OCI añadidos: `org.opencontainers.image.source`, `...revision` (SHA del commit) y `...version`.

**Artefacto resultante**: una imagen en ECR

```
<cuenta>.dkr.ecr.<región>.amazonaws.com/votium/cc-<chaincode>:vX.Y.Z
```

para `linux/arm64`, con su digest. Solo se publica el tag de versión (no `latest` ni `sha-<commit>`).

## Requisitos previos para publicar

- Repositorios ECR creados e inmutables:

  ```bash
  for cc in elections candidates voters voting; do
    aws ecr create-repository --repository-name votium/cc-$cc \
      --image-tag-mutability IMMUTABLE \
      --image-scanning-configuration scanOnPush=true
  done
  ```

- Rol IAM con proveedor OIDC de GitHub y permiso de push a esos repositorios.
- Variables de repositorio en GitHub: `AWS_ROLE_ARN` y `AWS_REGION`.

> Nota: `docs/DEPLOYMENT.md` menciona repositorios `votium/<cc>`; el workflow real usa `votium/cc-<cc>`.

## Construcción y publicación manual/local

Construir localmente (equivale al paso del job `unit`):

```bash
docker build -t votium-voting:local chaincodes/voting
```

Publicar manualmente a ECR (misma plataforma que el release):

```bash
AWS_REGION=us-east-1
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REGISTRY=$ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com

aws ecr get-login-password --region "$AWS_REGION" \
  | docker login --username AWS --password-stdin "$REGISTRY"

docker buildx build \
  --platform linux/arm64 \
  --push \
  -t "$REGISTRY/votium/cc-voting:v1.0.0" \
  chaincodes/voting
```

No hace falta `docker run`: la imagen la ejecuta el peer de Fabric, que define `CORE_PEER_ADDRESS` y `CORE_CHAINCODE_ID_NAME`. Tras publicar, actualiza el *chaincode definition* en la red (ver `docs/DEPLOYMENT.md`).
