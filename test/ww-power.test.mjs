import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createAmtClient, digestAuthorization, parseDigestChallenge } from "../lib/recovery/ww-recovery-amt.mjs";
import { reasonToStayAwake, waitUntilAsleep, wakeMachine } from "../lib/ww-power.mjs";

const md5 = (text) => createHash("md5").update(text).digest("hex");

// A machine that needs `boot` ms from power to Windows, on a simulated clock.
function machine({ state = "hibernate", boot = 30_000, packetWorks = true, amtWorks = true } = {}) {
  let clock = 0;
  let onAt = state === "on" ? 0 : null;
  const sent = { packets: 0, amt: 0 };
  const turnOn = () => { onAt ??= clock; };
  return {
    sent,
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    isUp: async () => onAt !== null && clock - onAt >= boot,
    sendPacket: async () => { sent.packets += 1; if (packetWorks) turnOn(); },
    amt: {
      getPowerState: async () => { if (!amtWorks) throw new Error("no AMT"); return onAt === null ? state : "on"; },
      powerOn: async () => { sent.amt += 1; if (!amtWorks) throw new Error("no AMT"); turnOn(); },
    },
  };
}

test("digest login matches the RFC 2617 example", () => {
  const challenge = parseDigestChallenge('Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"');
  const header = digestAuthorization({ challenge, user: "Mufasa", password: "Circle Of Life", method: "GET", uri: "/dir/index.html", cnonce: "0a4f113b" });
  assert.match(header, /response="6629fae49393a05397450978507c4ef1"/);
  assert.equal(parseDigestChallenge("Basic realm=x"), null);
});

test("the AMT client logs in, names the power state and powers on; a refusal is an error", async () => {
  let refuse = false;
  const seen = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const login = /response="(\w+)"/.exec(request.headers.authorization || "")?.[1];
    if (!login) {
      response.writeHead(401, { "www-authenticate": 'Digest realm="Digest:3B43", nonce="n1", stale="false", qop="auth"' }).end();
      return;
    }
    const cnonce = /cnonce="(\w+)"/.exec(request.headers.authorization)[1];
    const good = md5(`${md5("admin:Digest:3B43:right")}:n1:00000001:${cnonce}:auth:${md5("POST:/wsman")}`);
    if (login !== good) { response.writeHead(401).end(); return; }
    seen.push(body);
    response.writeHead(200).end(body.includes("RequestPowerStateChange_INPUT")
      ? `<g:ReturnValue>${refuse ? 2 : 0}</g:ReturnValue>` : "<g:PowerState>8</g:PowerState>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const at = { host: "127.0.0.1", port: server.address().port };
    const amt = createAmtClient({ ...at, getPassword: async () => "right" });
    assert.equal(await amt.getPowerState(), "off");
    await amt.powerOn();
    assert.match(seen.at(-1), /<r:PowerState>2<\/r:PowerState>/);
    refuse = true;
    await assert.rejects(amt.powerOn(), /did not power the machine on \(code 2\)/);
    await assert.rejects(createAmtClient({ ...at, getPassword: async () => "wrong" }).getPowerState(), /refused the request \(401\)/);
  } finally {
    server.close();
  }
});

test("a hibernated machine wakes by packet alone, and success means the agent answered", async () => {
  const sakura = machine();
  const result = await wakeMachine({ ...sakura });
  assert.equal(result.ok, true);
  assert.equal(result.from, "hibernate");
  assert.equal(result.by, "wol");
  assert.ok(result.seconds >= 30);
  assert.equal(sakura.sent.amt, 0);
});

test("full off ignores packets, so AMT turns it on", async () => {
  const sakura = machine({ state: "off", packetWorks: false });
  const result = await wakeMachine({ ...sakura });
  assert.deepEqual([result.ok, result.from, result.by], [true, "off", "amt"]);
  assert.equal(sakura.sent.amt, 1);
  assert.ok(result.powerSeconds <= 2, "AMT is used at once, not after waiting for packets");
});

test("without AMT the packets still wake it; when nothing works the result says so", async () => {
  assert.equal((await wakeMachine({ ...machine({ amtWorks: false }) })).ok, true);
  const dead = machine({ amtWorks: false, packetWorks: false });
  const result = await wakeMachine({ ...dead, timeoutMs: 60_000 });
  assert.equal(result.ok, false);
  assert.equal(result.amtError, "no AMT");
});

test("a machine already up is left alone, and one that is starting gets no second signal", async () => {
  const up = machine({ state: "on", boot: 0 });
  const marks = [];
  const mark = (name) => async () => { marks.push(name); };
  assert.equal((await wakeMachine({ ...up, beforeSignal: mark("up") })).already, true);
  const starting = machine({ state: "on" });
  assert.equal((await wakeMachine({ ...starting, beforeSignal: mark("starting") })).ok, true);
  await wakeMachine({ ...machine({ state: "off" }), beforeSignal: mark("off") });
  assert.deepEqual(marks, ["off"], "only a machine that agents turn on stays dark");
  assert.deepEqual([up.sent, starting.sent], [{ packets: 0, amt: 0 }, { packets: 0, amt: 0 }]);
});

test("a test of one way on uses only that way", async () => {
  const byAmt = machine();
  assert.equal((await wakeMachine({ ...byAmt, via: "amt" })).by, "amt");
  assert.equal(byAmt.sent.packets, 0);
  const byPacket = machine({ state: "off", packetWorks: false });
  assert.equal((await wakeMachine({ ...byPacket, via: "wol", timeoutMs: 40_000 })).ok, false);
  assert.equal(byPacket.sent.amt, 0);
});

test("hibernating is proved by the power state, and stays off limits while Sakura is in use", async () => {
  const sakura = machine({ state: "hibernate" });
  assert.equal((await waitUntilAsleep(sakura)).state, "hibernate");
  assert.equal((await waitUntilAsleep({ ...machine({ state: "on" }), timeoutMs: 10_000 })).ok, false);
  assert.match(reasonToStayAwake({ roomJobs: 3, idle: "90" }), /compiling/);
  assert.match(reasonToStayAwake({ idle: "2" }), /used it 2 min ago/);
  assert.match(reasonToStayAwake({}), /did not say/);
  assert.deepEqual(["10", "5084", "nobody"].map((idle) => reasonToStayAwake({ idle })), ["", "", ""]);
});
