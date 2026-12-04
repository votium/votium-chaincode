# votium-chaincode

Chaincodes de Hyperledger Fabric para Votium: gestión del ciclo de elecciones, candidatos, padrón y votación anónima con firma ciega RSA (RFC 9474). Desarrollado en JavaScript (Node.js) sobre el canal `channel-votium`.

## Stack

| Componente | Versión / herramienta |
|---|---|
| Runtime | Node.js 20 (CI y Docker); `engines` exige `>=18` |
| Fabric | `fabric-contract-api` ~2.5.0, `fabric-shim` ~2.5.0 |
| Pruebas | Runner nativo `node:test` |
| Firma ciega (integración) | `@cloudflare/blindrsa-ts` 0.4.6 (`RSABSSA-SHA384-PSS-Deterministic`) |
| Imagen | `node:20-alpine`, publicada como `linux/arm64` |
| CI/CD | GitHub Actions + Amazon ECR (OIDC) |

## Chaincodes

| Chaincode | Propósito | Política de endorsement |
|---|---|---|
| `elections` | Ciclo de vida de la elección | `AND` Org1–Org4 |
| `candidates` | Registro de candidatos | `AND` Org1+Org2 |
| `voters` | Padrón y emisión de firmas | `AND` Org1+Org2 |
| `voting` | Registro anónimo de votos y escrutinio | `OutOf(3)` Org1–Org4 |

Detalle de funciones, validaciones y modelo de datos en [`docs/chaincodes.md`](docs/chaincodes.md).

## Estructura

```
chaincodes/
  <cc>/                 # elections | candidates | voters | voting
    index.js            # exporta el contrato
    lib/<cc>.js         # lógica del chaincode
    test/               # pruebas unitarias + helpers (copia de common/)
    util.js             # copia de common/util.js (no editar)
    Dockerfile
    package.json
common/
  util.js               # fuente única de utilidades compartidas
  test-helpers.js       # FakeStub para pruebas
integration/            # pruebas entre los 4 contratos y firma ciega real
scripts/sync-common.sh  # sincroniza common/ a cada chaincode
docs/                   # documentación técnica
.github/workflows/      # CI y release
```

## Comandos básicos

```bash
# Sincronizar utilidades compartidas (tras editar common/)
./scripts/sync-common.sh

# Pruebas unitarias de un chaincode
(cd chaincodes/voting && npm ci && npm test)

# Pruebas de integración (requiere deps de los 4 chaincodes)
for c in elections candidates voters voting; do (cd chaincodes/$c && npm ci); done
npm ci && npm run test:integration

# Construir la imagen localmente
docker build -t votium-voting:local chaincodes/voting
```

El CI ejecuta además `./scripts/sync-common.sh --check`; nunca edites las copias de `util.js` o `test/helpers.js` dentro de cada chaincode.

## Documentación

- [`docs/chaincodes.md`](docs/chaincodes.md) — catálogo de contratos, funciones, validaciones y modelo de datos.
- [`docs/build-and-release.md`](docs/build-and-release.md) — Dockerfiles, CI y publicación de imágenes en ECR.
- [`docs/testing.md`](docs/testing.md) — pruebas unitarias, integración y doble de prueba.
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — despliegue en la red, políticas, lifecycle y flujo backend.
