# Guía de pruebas

El repositorio usa el runner nativo de Node (`node:test`) sin frameworks adicionales. Hay dos niveles: pruebas unitarias por chaincode e integración entre los cuatro contratos.

## Pruebas unitarias

Cada chaincode tiene su propio runner:

```bash
(cd chaincodes/elections && npm ci && npm test)
(cd chaincodes/candidates && npm ci && npm test)
(cd chaincodes/voters    && npm ci && npm test)
(cd chaincodes/voting    && npm ci && npm test)
```

- Script: `node --test test/*.test.js`.
- Archivos: `chaincodes/<cc>/test/<cc>.test.js`.

### Doble de prueba (`test/helpers.js`)

`common/test-helpers.js` (copiado a `chaincodes/<cc>/test/helpers.js`) implementa un `FakeStub` que simula `ChaincodeStub`/`Context` sin red:

- Estado en memoria (`getState`, `putState`, `getStateByPartialCompositeKey`, paginación con bookmark).
- `createCompositeKey` compatible con el formato de Fabric.
- `getTxTimestamp` controlable con `makeCtx({ now })` y `ctx.at(iso)` para probar ventanas temporales.
- `ctx.as(msp)` para cambiar el MSP de la identidad y verificar permisos.
- `stub.chaincodes[nombre]` para simular las llamadas `invokeChaincode` entre chaincodes.
- `stub.events` para inspeccionar eventos emitidos.
- Utilidades `ok`, `notFound` y `rejects(promise, code)` (verifica el prefijo `CODE:`).

Las pruebas unitarias **no** necesitan una red Fabric ni Docker. Al cambiar `common/`, ejecuta `./scripts/sync-common.sh` antes de probar.

## Pruebas de integración

```bash
npm ci
npm run test:integration   # node --test integration/*.test.mjs
```

Requieren las dependencias de los cuatro chaincodes instaladas (`npm ci` en cada uno) porque los tests cargan los contratos directamente. La raíz aporta `@cloudflare/blindrsa-ts` 0.4.6 para firmas ciegas reales.

- `integration/lifecycle.test.mjs`: ciclo completo (crear elección, candidatos, padrón, emitir firma, votar, reemisión tras expiración, `MarkVotedBatch` diferido, cierre, conteo, publicación). Genera firmas RFC 9474 `RSABSSA-SHA384-PSS-Deterministic` reales y verifica el anonimato (ningún `voterHash` en `voting` ni `nullifier` en `voters`).
- `integration/auditor.test.mjs`: recorre **todas** las funciones públicas de los cuatro contratos y comprueba que `Org5MSP` solo puede leer y nunca modifica el estado. Si se agrega una función nueva, se asume escritura salvo que se añada a `READ_ONLY`; actualiza esa lista al agregar lecturas.

Los tests de integración conectan los contratos entre sí por sus nombres reales (`Elections:GetElection`, `Candidates:GetCandidate`, etc.) sobre `FakeStub`, por lo que detectan cambios de nombre o de contrato cruzado.

## Sincronización de `common/`

`scripts/sync-common.sh` copia `common/util.js` y `common/test-helpers.js` a cada chaincode. El CI y el release ejecutan `--check`:

```bash
./scripts/sync-common.sh          # aplica cambios
./scripts/sync-common.sh --check  # solo verifica (falla si hay diferencias)
```

Nunca edites `chaincodes/<cc>/util.js` ni `chaincodes/<cc>/test/helpers.js` directamente.

## Linting y formato

No hay linter ni formateador configurado (no existe `.eslintrc`, `prettier` ni script de lint). La validación automática se limita a las pruebas y al chequeo de sincronización de `common/`.

## Cobertura por contrato

| Contrato | Qué cubren las pruebas |
|---|---|
| `elections` | Creación, validaciones de argumentos/llave, duplicados, permisos, transiciones y ventanas de fecha. |
| `candidates` | Registro, estado `CREATED`, duplicados, permisos, listado por elección. |
| `voters` | Carga idempotente del padrón, validaciones, `IssueToken` y TTL, reemisión, `MarkVoted`/`MarkVotedBatch`, permisos y determinismo de serialización. |
| `voting` | Firma válida/inválida, nullifier único, ventana/estado, ocultamiento de resultados, paginación y conteo. |
