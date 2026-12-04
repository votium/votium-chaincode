# Catálogo de chaincodes

El repositorio contiene cuatro chaincodes de Hyperledger Fabric (Node.js, `fabric-contract-api` ~2.5.0) que se despliegan en el canal `channel-votium`. Cada chaincode vive en `chaincodes/<nombre>/` y expone un único contrato.

| Chaincode | Contrato | Política de endorsement | Archivo principal |
|---|---|---|---|
| `elections` | `Elections` | `AND('Org1MSP.peer','Org2MSP.peer','Org3MSP.peer','Org4MSP.peer')` | `chaincodes/elections/lib/elections.js` |
| `candidates` | `Candidates` | `AND('Org1MSP.peer','Org2MSP.peer')` | `chaincodes/candidates/lib/candidates.js` |
| `voters` | `Voters` | `AND('Org1MSP.peer','Org2MSP.peer')` | `chaincodes/voters/lib/voters.js` |
| `voting` | `Voting` | `OutOf(3,'Org1MSP.peer','Org2MSP.peer','Org3MSP.peer','Org4MSP.peer')` | `chaincodes/voting/lib/voting.js` |

Los nombres exactos de chaincode están en `common/util.js` (`CC`) y deben coincidir con el *chaincode definition*. Las llamadas entre chaincodes usan esos nombres.

## Elementos compartidos (`common/util.js`)

`common/util.js` es la fuente única de utilidades. `scripts/sync-common.sh` lo copia a `chaincodes/<cc>/util.js` y `common/test-helpers.js` a `chaincodes/<cc>/test/helpers.js`. **No editar las copias**: el CI falla con `sync-common.sh --check` si están desincronizadas.

- **Identidades** (`MSP`): `Org1MSP` (Secretaría General, opera el backend), `Org2MSP` (Vicerrectoría Académica), `Org3MSP` (Estudiantes), `Org4MSP` (Profesores), `Org5MSP` (Auditor, solo lectura). `ADMINS = [Org1, Org2]`, `BACKEND = [Org1]`.
- **Permisos**: `requireMsp(ctx, allowed)` lee `clientIdentity.getMSPID()` y lanza `FORBIDDEN` si no está permitido. Se evalúa antes de tocar el estado.
- **Validaciones**: `assertId` (1–64 chars `[A-Za-z0-9_-]`), `assertHex64` (HMAC en hex minúscula de 64 chars), `assertText` (obligatorio, máx. 200), `parseDate` (ISO-8601 con zona, normaliza a UTC).
- **Tiempo determinista**: `txMillis`/`txTime` usan `stub.getTxTimestamp()`. Nunca se usa `Date.now()` en chaincode.
- **Serialización determinista**: `stringify` ordena recursivamente las claves del JSON. Evita que la caché del peer y CouchDB serialicen distinto y rompan el endorsement (`ProposalResponsePayloads do not match`).
- **Estado**: `readJson`/`putJson` (JSON con claves ordenadas), `collect` (recorre un iterador).
- **Llamadas entre chaincodes**: `getElection`, `getCandidate`, `listCandidates` usan `stub.invokeChaincode` en **solo lectura** sobre el mismo canal. Si el status no es 200 lanzan `NOT_FOUND`.
- **Criptografía**: `assertRsaPublicKey` (PEM público RSA ≥ 2048, rechaza privadas), `tokenMessage(electionId, nullifier) => "votium|v1|<electionId>|<nullifier>"`, `verifyTokenSignature` (RSASSA-PSS SHA-384, salt 48, compatible con la firma des-cegada de RFC 9474 `RSABSSA-SHA384-PSS-Deterministic`).
- **Eventos**: `emit(ctx, name, payload)` publica `setEvent` con JSON determinista.

### Códigos de error

Los errores se lanzan como `Error("<CODE>: <mensaje>")` para que el backend los mapee a HTTP.

`FORBIDDEN`, `INVALID_ARGUMENT`, `INVALID_STATE`, `NOT_FOUND`, `ALREADY_EXISTS`, `OUT_OF_WINDOW`, `ELECTION_NOT_ACTIVE`, `RESULTS_NOT_AVAILABLE`, `TOKEN_ACTIVE`, `ALREADY_VOTED`, `NOT_IN_ROLL`, `NO_TOKEN_ISSUED`, `NULLIFIER_USED`, `INVALID_SIGNATURE`.

### Estados de la elección

`CREATED → ACTIVE → CLOSED → PUBLISHED` y `CREATED → CANCELED`.

## `elections` (`Elections`)

**Propósito**: ciclo de vida de la elección y almacenamiento de la llave pública usada para verificar los votos.

**Estado**: clave compuesta `election/electionId`. Documento:

```json
{
  "docType": "election",
  "electionId": "E1",
  "name": "Rector 2026",
  "startDate": "2026-11-10T13:00:00.000Z",
  "endDate": "2026-11-10T23:00:00.000Z",
  "status": "CREATED",
  "signingPublicKey": "-----BEGIN PUBLIC KEY-----\n...",
  "createdBy": "Org1MSP",
  "updatedBy": "Org1MSP",
  "timeline": { "createdAt": "...", "startedAt": "...", "closedAt": "...", "publishedAt": "...", "canceledAt": "..." }
}
```

**Transacciones**:

| Función | Parámetros | Devuelve | Permiso |
|---|---|---|---|
| `CreateElection` | `electionId, name, startDate, endDate, signingPublicKey` | Elección creada (JSON) | Org1, Org2 |
| `StartElection` | `electionId` | Elección en `ACTIVE` | Org1, Org2 |
| `CancelElection` | `electionId` | Elección en `CANCELED` | Org1, Org2 |
| `CloseElection` | `electionId` | Elección en `CLOSED` | Org1, Org2 |
| `PublishElection` | `electionId` | Elección en `PUBLISHED` | Org1, Org2 |
| `GetElection` | `electionId` | Elección (JSON) | Cualquier MSP |
| `ListElections` | — | Arreglo JSON de elecciones | Cualquier MSP |

**Validaciones y reglas**:

- `electionId` cumple `assertId`; `name` obligatorio (máx. 200); fechas ISO-8601 con zona y `startDate < endDate`.
- `signingPublicKey` debe ser PEM público RSA ≥ 2048; se reexporta normalizado en SPKI.
- `CreateElection` falla con `ALREADY_EXISTS` si la clave ya existe.
- Transiciones (`_change`): `Start` exige `CREATED` y que el timestamp de la tx esté en `[startDate, endDate]`; `Cancel` exige `CREATED`; `Close` exige `ACTIVE` y `txTime >= endDate`; `Publish` exige `CLOSED`.
- Cada cambio actualiza `status`, `updatedBy`, el sello correspondiente en `timeline` y emite el evento `ElectionStatusChanged` con `{ electionId, status }`.

**Notas técnicas**: las demás chaincodes consultan `Elections:GetElection` en solo lectura para validar estado, ventana y llave pública. `ListElections` usa `getStateByPartialCompositeKey('election', [])`.

## `candidates` (`Candidates`)

**Propósito**: registrar candidatos por elección y consultarlos.

**Estado**: clave compuesta `candidate/electionId/candidateId`. Documento `{ docType: 'candidate', electionId, candidateId, name, registeredBy, registeredAt }`.

**Transacciones**:

| Función | Parámetros | Devuelve | Permiso |
|---|---|---|---|
| `RegisterCandidate` | `electionId, candidateId, name` | Candidato (JSON) | Org1, Org2 |
| `GetCandidate` | `electionId, candidateId` | Candidato (JSON) | Cualquier MSP |
| `ListCandidates` | `electionId` | Arreglo JSON de candidatos | Cualquier MSP |

**Validaciones y reglas**:

- `electionId` y `candidateId` cumplen `assertId`; `name` obligatorio (máx. 200).
- Antes de registrar consulta la elección (`U.getElection`); debe existir y estar en `CREATED`, si no lanza `NOT_FOUND` o `INVALID_STATE`.
- Duplicados: `ALREADY_EXISTS`.
- `ListCandidates` filtra por `electionId` con `getStateByPartialCompositeKey('candidate', [electionId])`.

**Notas técnicas**: `voting` llama a `Candidates:GetCandidate` y `Candidates:ListCandidates` en solo lectura. Por eso todos los peers endosantes deben tener instalados ambos chaincodes.

## `voters` (`Voters`)

**Propósito**: padrón por elección y control de emisión de firmas ciegas sin almacenar datos personales. Solo guarda `voterHash = HMAC-SHA256(secreto_backend, id_votante)` en hex.

**Estado**: clave compuesta `voter/electionId/voterHash`. Documento:

```json
{
  "docType": "voter",
  "electionId": "E1",
  "voterHash": "<64 hex>",
  "status": "ELIGIBLE | ISSUED | VOTED",
  "issuedCount": 0,
  "tokenExpiresAt": null,
  "registeredAt": "...",
  "lastIssuedAt": "...",
  "votedAt": "..."
}
```

**Constantes**: `TOKEN_TTL_SECONDS = 300` (5 min), `MAX_BATCH = 500`.

**Transacciones**:

| Función | Parámetros | Devuelve | Permiso |
|---|---|---|---|
| `RegisterVoters` | `electionId, voterHashesJson` | `{ electionId, received, inserted, skipped }` | Org1, Org2 |
| `GetVoterStatus` | `electionId, voterHash` | `{ electionId, voterHash, status, tokenActive, tokenExpiresAt, canIssueToken }` | Cualquier MSP |
| `IssueToken` | `electionId, voterHash` | `{ electionId, tokenExpiresAt, issuedCount }` | Org1 (backend) |
| `MarkVoted` | `electionId, voterHash` | `{ electionId, marked, alreadyVoted, rejected }` | Org1 (backend) |
| `MarkVotedBatch` | `electionId, voterHashesJson` | igual que `MarkVoted` | Org1 (backend) |

**Validaciones y reglas**:

- `_parseHashes` exige un arreglo JSON de 1 a 500 hashes válidos (`assertHex64`), deduplica y falla con `INVALID_ARGUMENT` en caso contrario.
- `RegisterVoters` exige elección en `CREATED` y es idempotente: los hashes ya cargados se omiten (`skipped`).
- `GetVoterStatus` devuelve `status: NOT_FOUND`, `canIssueToken: false` si el hash no está en el padrón. `tokenActive` es `true` solo si `status == ISSUED` y no expiró; `canIssueToken` es `true` para `ELIGIBLE` o `ISSUED` expirado.
- `IssueToken` exige elección `ACTIVE`, timestamp dentro de la ventana y hash en el padrón (`NOT_IN_ROLL`). Rechaza `VOTED` (`ALREADY_VOTED`) y una firma vigente (`TOKEN_ACTIVE`). La expiración es `min(now + 300s, endDate)`. Solo puede haber una firma vigente por votante.
- `MarkVoted`/`MarkVotedBatch` exigen elección `ACTIVE` o `CLOSED` (el lote puede llegar tras el cierre). Marcan `VOTED` solo si el votante estaba `ISSUED`; los ya marcados cuentan en `alreadyVoted`; los que no están en padrón o no tienen firma se devuelven en `rejected` con `NOT_IN_ROLL` / `NO_TOKEN_ISSUED`. `MarkVoted` falla con el código del primer rechazo; `MarkVotedBatch` no falla y reporta.

**Notas técnicas**: `IssueToken`/`MarkVoted*` reservan/consumen la firma, pero no vinculan el voto con el votante. `MarkVotedBatch` está pensado para ejecutarse de forma diferida y con hashes mezclados para mitigar la correlación temporal con `CastVote`.

## `voting` (`Voting`)

**Propósito**: registrar votos anónimos y calcular el escrutinio. El voto no contiene referencia al votante: solo candidato, nullifier y firma.

**Estado**: clave compuesta `vote/electionId/nullifier`. Documento `{ docType: 'vote', electionId, candidateId, nullifier, signature }` (sin `votedAt` a propósito).

**Constantes**: `DEFAULT_PAGE = 200`, `MAX_PAGE = 1000`.

**Transacciones**:

| Función | Parámetros | Devuelve | Permiso |
|---|---|---|---|
| `CastVote` | `electionId, candidateId, nullifier, signature` | `{ electionId, nullifier, accepted: true }` | Org1 (backend) |
| `GetVotesByElection` | `electionId, pageSize?, bookmark?` | `{ electionId, count, hasMore, nextBookmark, votes }` | Cualquier MSP (incl. Org5) |
| `GetTally` | `electionId` | `{ electionId, status, total, results: [{ candidateId, name, votes }] }` | Cualquier MSP (incl. Org5) |

**Validaciones y reglas**:

- `CastVote` exige elección `ACTIVE` y timestamp dentro de la ventana (`ELECTION_NOT_ACTIVE`/`OUT_OF_WINDOW`), que el candidato exista (`NOT_FOUND`) y que la firma sea válida (`INVALID_SIGNATURE`). La firma se verifica sobre `tokenMessage(electionId, nullifier)` con la llave pública guardada en la elección.
- El nullifier es único por elección: si la clave ya existe lanza `NULLIFIER_USED`.
- `GetVotesByElection` y `GetTally` solo están disponibles con la elección `CLOSED` o `PUBLISHED` (`RESULTS_NOT_AVAILABLE`). Mientras está `ACTIVE` no se exponen resultados.
- `GetVotesByElection` pagina con `getStateByPartialCompositeKeyWithPagination`; `pageSize` se acota a `[1, 1000]` (por defecto 200). `hasMore` es `true` si se llenó la página; `nextBookmark` es el bookmark del peer.
- `GetTally` incluye candidatos con 0 votos y cuenta recorriendo los votos de la elección.

**Notas técnicas**: `_countVotes` existe como helper interno, pero la transacción pública de conteo es `GetTally`. La validez criptográfica depende de que el votante solo pueda producir un nullifier por elección (propiedad del esquema ZKP); la firma ciega por sí sola no expira.

## Relaciones entre chaincodes

- `candidates`, `voters` y `voting` consultan `elections` (`GetElection`).
- `voting` consulta `candidates` (`GetCandidate`, `ListCandidates`).
- Todas las llamadas cruzadas son de solo lectura y por el mismo canal. Todos los peers que endosan deben tener instalados los cuatro chaincodes.
- El auditor (`Org5MSP`) no aparece en ninguna política de escritura y el código rechaza su MSP en toda escritura. Solo usa `evaluateTransaction` sobre las funciones de lectura.
