# Votium · Chaincodes — guía de despliegue e integración

Canal: `channel-votium` · Lenguaje: JavaScript (Node 20) · Librerías: `fabric-contract-api`/`fabric-shim` ~2.5.0

## 1. Chaincodes y políticas de endorsement

| Chaincode (`--name`) | Contrato | `--signature-policy` | Funciones |
|---|---|---|---|
| `elections` | `Elections` | `AND('Org1MSP.peer','Org2MSP.peer','Org3MSP.peer','Org4MSP.peer')` | CreateElection, StartElection, CancelElection, CloseElection, PublishElection, GetElection, ListElections |
| `candidates` | `Candidates` | `AND('Org1MSP.peer','Org2MSP.peer')` | RegisterCandidate, GetCandidate, ListCandidates |
| `voters` | `Voters` | `AND('Org1MSP.peer','Org2MSP.peer')` | RegisterVoters, GetVoterStatus, IssueToken, MarkVoted, MarkVotedBatch |
| `voting` | `Voting` | `OutOf(3,'Org1MSP.peer','Org2MSP.peer','Org3MSP.peer','Org4MSP.peer')` | CastVote, GetVotesByElection, GetTally |

- Org5 (auditor) no aparece en ninguna política y el código además rechaza su MSP en toda escritura. Solo usa `evaluateTransaction`.
- Los nombres de chaincode están en `common/util.js` (`CC`). Deben coincidir con el *definition*; si cambian, se edita ahí y se corre `./scripts/sync-common.sh`.
- Las llamadas entre chaincodes (`voting`/`candidates`/`voters` → `elections`, `voting` → `candidates`) son **solo lectura** y van por el mismo canal; todos los peers que endosan deben tener instalados los 4 chaincodes.
- Cada invocación debe usar *service discovery* del Gateway para que se seleccione el conjunto de endosantes que satisface la política.

### Quién puede invocar cada función (control en el código)

| Función | MSP permitido |
|---|---|
| CreateElection, Start/Cancel/Close/Publish, RegisterCandidate, RegisterVoters | Org1MSP, Org2MSP |
| IssueToken, MarkVoted, MarkVotedBatch, CastVote (los dispara el backend) | Org1MSP |
| Get*/List*/GetTally/GetVotesByElection | cualquier MSP |

## 2. Estados de la elección

`CREATED → ACTIVE → CLOSED → PUBLISHED`, y `CREATED → CANCELED`.

| Acción | Estado requerido | Validación de fecha (timestamp de la tx) |
|---|---|---|
| Start | CREATED | `startDate ≤ ahora ≤ endDate` |
| Cancel | CREATED | — |
| Close | ACTIVE | `ahora ≥ endDate` |
| Publish | CLOSED | — |
| RegisterCandidate / RegisterVoters | CREATED | — |
| IssueToken / CastVote | ACTIVE | `startDate ≤ ahora ≤ endDate` |
| MarkVoted(Batch) | ACTIVE o CLOSED | — (el lote puede llegar tras el cierre) |
| GetVotesByElection / GetTally | CLOSED o PUBLISHED | — |

## 3. Argumentos (todos son strings)

```
Elections:CreateElection(electionId, name, startDate, endDate, signingPublicKeyPem)   fechas ISO-8601 con zona
Elections:Start|Cancel|Close|PublishElection(electionId)
Elections:GetElection(electionId) · Elections:ListElections()
Candidates:RegisterCandidate(electionId, candidateId, name)
Candidates:GetCandidate(electionId, candidateId) · Candidates:ListCandidates(electionId)
Voters:RegisterVoters(electionId, '["<hmac64>", ...]')            máx. 500 por tx
Voters:GetVoterStatus(electionId, voterHash)  → {status, tokenActive, tokenExpiresAt, canIssueToken}
Voters:IssueToken(electionId, voterHash)      → {tokenExpiresAt, issuedCount}
Voters:MarkVoted(electionId, voterHash) · Voters:MarkVotedBatch(electionId, '["<hmac64>", ...]')
Voting:CastVote(electionId, candidateId, nullifierHex64, signatureBase64)
Voting:GetVotesByElection(electionId, pageSize?, bookmark?)  → {votes, hasMore, nextBookmark}
Voting:GetTally(electionId)
```
Los errores llevan un código como prefijo (`TOKEN_ACTIVE: ...`, `ALREADY_VOTED`, `NOT_IN_ROLL`, `NULLIFIER_USED`, `INVALID_SIGNATURE`, `ELECTION_NOT_ACTIVE`, `OUT_OF_WINDOW`, `INVALID_STATE`, `FORBIDDEN`, `NOT_FOUND`, `ALREADY_EXISTS`, `INVALID_ARGUMENT`, `RESULTS_NOT_AVAILABLE`) para que el backend los mapee a respuestas HTTP.

## 4. Contrato criptográfico con el backend

- `voterHash` = `HMAC-SHA256(secreto_del_backend, idDelVotante)` en hex minúscula (64 chars). Nunca cédula/correo en claro.
- Firma ciega: **RFC 9474, `RSABSSA-SHA384-PSS-Deterministic`**, RSA ≥ 2048. La llave pública (PEM SPKI) se guarda en la elección al crearla.
- Mensaje firmado: `votium|v1|<electionId>|<nullifier>` (UTF-8). `nullifier` = 32 bytes en hex.
- El chaincode verifica con `crypto.verify('sha384', …, {padding: PSS, saltLength: 48})`; está probado contra `@cloudflare/blindrsa-ts` (ver `integration/`).
- **Requisito del esquema ZKP:** un votante solo puede producir **un** nullifier por elección (p. ej. `H(secretoDelVotante ‖ electionId)` con prueba de que el secreto está ligado a su identidad). La firma ciega por sí sola no expira; lo que hace inofensivas las re-emisiones es esa unicidad del nullifier.

## 5. Flujo hacia la red

| Paso | Endpoint backend | Transacciones |
|---|---|---|
| 1. Pedir firma | autenticado | `GetVoterStatus` → `IssueToken` → firma ciega al frontend |
| 2. Votar | anónimo | `CastVote` |
| 3. "Ya voté" | autenticado | marca local inmediata en el backend + `MarkVotedBatch` **diferido** |

Mitigación de correlación por tiempos (paso 3): el backend guarda la marca en su BD (bloquea nuevas firmas al instante), responde 200, y un job cada N minutos (p. ej. 10) envía `MarkVotedBatch` con los hashes pendientes **mezclados al azar**, un lote por elección. Antes de `CloseElection`, el job debe vaciar la cola.

Firma perdida: el usuario solo espera a que venza `tokenExpiresAt` (5 min, constante `TOKEN_TTL_SECONDS` en `voters.js`) y vuelve a pedirla; el backend muestra el tiempo restante.

## 6. Lifecycle (para el repo `fabric-network`)

Misma política en `approveformyorg` de cada org y en `commit`; `sequence` sube en 1 por cada cambio de versión/política.

```bash
peer lifecycle chaincode approveformyorg -o "$ORDERER" --tls --cafile "$ORDERER_CA" \
  --channelID channel-votium --name elections --version 1.0.0 --sequence 1 \
  --package-id "$PACKAGE_ID" \
  --signature-policy "AND('Org1MSP.peer','Org2MSP.peer','Org3MSP.peer','Org4MSP.peer')"
# idem para candidates, voters (AND Org1+Org2) y voting (OutOf 3)
peer lifecycle chaincode commit  ...mismos flags... --peerAddresses ...
```
Org5 debe instalar los chaincodes si va a consultar desde su propio peer; no necesita estar en las políticas de endorsement.

Tabla a entregar por release: chaincode · imagen (`<acct>.dkr.ecr.<region>.amazonaws.com/votium/<cc>:<version>`) · digest · `sequence` · política.

## 7. ECR y releases

```bash
for cc in elections candidates voters voting; do
  aws ecr create-repository --repository-name votium/$cc \
    --image-tag-mutability IMMUTABLE --image-scanning-configuration scanOnPush=true
done
```
- CI (`ci.yml`): en cada PR, tests por chaincode + build de la imagen + prueba de integración.
- Release (`release.yml`): `git tag voting-v1.0.0 && git push origin voting-v1.0.0` publica `votium/voting:1.0.0` y `:sha-<commit>`.
- Pendiente (al final, como acordamos): crear el rol IAM con OIDC de GitHub y definir las variables del repo `AWS_ROLE_ARN` y `AWS_REGION`.

## 8. Desarrollo

```bash
./scripts/sync-common.sh                    # tras editar common/*
(cd chaincodes/voting && npm ci && npm test)
npm ci && npm run test:integration
```
