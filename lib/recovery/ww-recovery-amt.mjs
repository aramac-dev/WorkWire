// Intel AMT over WS-Management: read a machine's power state and power it on
// from full off. The management engine answers on standby power, so this works
// with no operating system running. AMT 7 speaks HTTP with digest login on 16992.
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";

const CIM = "http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/";
const WSMAN = "http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd";
const ADDRESSING = "http://schemas.xmlsoap.org/ws/2004/08/addressing";
const POWER_NAMES = Object.freeze({ 2: "on", 3: "sleep", 4: "sleep", 6: "off", 7: "hibernate", 8: "off", 9: "off" });
const md5 = (text) => createHash("md5").update(text).digest("hex");

export function parseDigestChallenge(header = "") {
  if (!/^digest\s/iu.test(header)) return null;
  const fields = {};
  for (const match of header.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/gu)) fields[match[1].toLowerCase()] = match[2] ?? match[3];
  return fields.realm && fields.nonce ? fields : null;
}

export function digestAuthorization({ challenge, user, password, method, uri, cnonce = randomBytes(8).toString("hex") }) {
  const { realm, nonce, opaque } = challenge;
  const ha1 = md5(`${user}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = (challenge.qop || "").split(",").map((value) => value.trim()).includes("auth") ? "auth" : "";
  const nc = "00000001";
  const response = md5(qop ? `${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}` : `${ha1}:${nonce}:${ha2}`);
  return `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}"`
    + (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : "") + (opaque ? `, opaque="${opaque}"` : "");
}

function envelope(action, resource, body = "", selectors = "") {
  return `<?xml version="1.0" encoding="utf-8"?><Envelope xmlns:a="${ADDRESSING}" xmlns:w="${WSMAN}" xmlns="http://www.w3.org/2003/05/soap-envelope">`
    + `<Header><a:Action>${action}</a:Action><a:To>/wsman</a:To><w:ResourceURI>${CIM}${resource}</w:ResourceURI><a:MessageID>1</a:MessageID>`
    + `<a:ReplyTo><a:Address>${ADDRESSING}/role/anonymous</a:Address></a:ReplyTo><w:OperationTimeout>PT60S</w:OperationTimeout>${selectors}</Header>`
    + `<Body>${body}</Body></Envelope>`;
}

function post({ host, port, body, authorization, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host, port, path: "/wsman", method: "POST", agent: false, timeout: timeoutMs, headers: {
      "content-type": "application/soap+xml;charset=UTF-8", "content-length": Buffer.byteLength(body), ...(authorization ? { authorization } : {}),
    } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error(`AMT at ${host} did not answer.`)));
    request.on("error", reject);
    request.end(body);
  });
}

/** getPassword is called once, on first use; the password stays in this process. */
export function createAmtClient({ host, port = 16992, user = "admin", getPassword, timeoutMs = 4000 }) {
  let password;
  async function call(action, resource, body, selectors) {
    const message = envelope(action, resource, body, selectors);
    const first = await post({ host, port, body: message, timeoutMs });
    const challenge = parseDigestChallenge(first.headers["www-authenticate"]);
    if (first.status !== 401 || !challenge) throw new Error(`AMT at ${host} answered ${first.status} without a login challenge.`);
    password ??= await getPassword();
    const reply = await post({ host, port, body: message, timeoutMs, authorization: digestAuthorization({ challenge, user, password, method: "POST", uri: "/wsman" }) });
    if (reply.status !== 200) throw new Error(`AMT at ${host} refused the request (${reply.status}).`);
    return reply.text;
  }
  return {
    /** "on", "sleep", "hibernate", "off" or "state N". */
    async getPowerState() {
      const text = await call("http://schemas.xmlsoap.org/ws/2004/09/transfer/Get", "CIM_AssociatedPowerManagementService");
      const code = /<(?:\w+:)?PowerState>(\d+)</u.exec(text)?.[1];
      if (!code) throw new Error(`AMT at ${host} reported no power state.`);
      return POWER_NAMES[code] || `state ${code}`;
    },
    /** Resolves once AMT accepts; it does not mean the system is up. */
    async powerOn() {
      const service = "CIM_PowerManagementService";
      const text = await call(`${CIM}${service}/RequestPowerStateChange`, service,
        `<r:RequestPowerStateChange_INPUT xmlns:r="${CIM}${service}"><r:PowerState>2</r:PowerState><r:ManagedElement>`
        + `<Address xmlns="${ADDRESSING}">${ADDRESSING}</Address><ReferenceParameters xmlns="${ADDRESSING}">`
        + `<ResourceURI xmlns="${WSMAN}">${CIM}CIM_ComputerSystem</ResourceURI><SelectorSet xmlns="${WSMAN}">`
        + `<Selector Name="CreationClassName">CIM_ComputerSystem</Selector><Selector Name="Name">ManagedSystem</Selector></SelectorSet>`
        + `</ReferenceParameters></r:ManagedElement></r:RequestPowerStateChange_INPUT>`);
      const code = /<(?:\w+:)?ReturnValue>(\d+)</u.exec(text)?.[1];
      if (code !== "0") throw new Error(`AMT at ${host} did not power the machine on (code ${code ?? "missing"}).`);
    },
  };
}
