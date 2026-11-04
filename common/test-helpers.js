'use strict';
/** Doble de prueba de ChaincodeStub/Context. FUENTE: common/test-helpers.js (se copia a chaincodes/<cc>/test/helpers.js). */

class FakeStub {
  constructor() {
    this.state = new Map();
    this.events = [];
    this.nowSec = 0;
    this.chaincodes = {}; // nombre -> (args) => {status, payload|message}
  }
  setNow(iso) { this.nowSec = Math.floor(Date.parse(iso) / 1000); }
  getTxTimestamp() { return { seconds: { toString: () => String(this.nowSec) }, nanos: 0 }; }
  createCompositeKey(type, attrs) { return `\u0000${type}\u0000${attrs.map((a) => `${a}\u0000`).join('')}`; }
  async getState(k) { return this.state.has(k) ? Buffer.from(this.state.get(k)) : Buffer.alloc(0); }
  async putState(k, v) { this.state.set(k, Buffer.from(v)); }
  _keys(prefix) { return [...this.state.keys()].filter((k) => k.startsWith(prefix)).sort(); }
  _iter(keys) {
    let i = 0;
    return {
      next: async () => (i < keys.length
        ? { value: { key: keys[i], value: this.state.get(keys[i++]) }, done: false }
        : { value: undefined, done: true }),
      close: async () => {},
    };
  }
  async getStateByPartialCompositeKey(type, attrs) {
    return this._iter(this._keys(this.createCompositeKey(type, attrs)));
  }
  async getStateByPartialCompositeKeyWithPagination(type, attrs, size, bookmark) {
    let keys = this._keys(this.createCompositeKey(type, attrs));
    if (bookmark) keys = keys.filter((k) => k > bookmark);
    const page = keys.slice(0, size);
    return {
      iterator: this._iter(page),
      metadata: { fetchedRecordsCount: page.length, bookmark: page.length ? page[page.length - 1] : '' },
    };
  }
  setEvent(name, payload) { this.events.push({ name, payload }); }
  async invokeChaincode(name, args) {
    const h = this.chaincodes[name];
    return h ? h(args) : { status: 500, message: `chaincode ${name} no disponible` };
  }
}

function makeCtx({ msp = 'Org1MSP', now = '2026-11-10T12:00:00Z', stub = new FakeStub() } = {}) {
  stub.setNow(now);
  const ctx = {
    stub,
    clientIdentity: { getMSPID: () => msp },
    as: (otherMsp) => makeCtx({ msp: otherMsp, now: new Date(stub.nowSec * 1000).toISOString(), stub }),
    at: (iso) => { stub.setNow(iso); return ctx; },
  };
  return ctx;
}

const ok = (obj) => ({ status: 200, payload: Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)) });
const notFound = (message) => ({ status: 500, message });

async function rejects(promise, code) {
  try { await promise; } catch (e) {
    if (code && !String(e.message).startsWith(`${code}:`)) {
      throw new Error(`Se esperaba el error ${code} pero fue: ${e.message}`);
    }
    return e;
  }
  throw new Error(`Se esperaba un error${code ? ` ${code}` : ''} y no ocurrió`);
}

module.exports = { FakeStub, makeCtx, ok, notFound, rejects };
