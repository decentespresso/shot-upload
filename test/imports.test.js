const assert = require("node:assert/strict");
const test = require("node:test");
const { loadPlugin, pump, shot } = require("./helpers");

function postedIds(harness) {
  return harness.proxyCalls.map((call) => JSON.parse(call.options.body).id);
}

function assertShotPost(call, { replace = false } = {}) {
  assert.equal(call.path, "support/api/shot_upload");
  assert.equal(call.options.method, "POST");
  assert.equal(call.options.contentType, "application/json");
  assert.equal(call.options.gzip, true);
  assert.deepEqual({ ...call.options.query }, replace ? { replace: "1" } : {});
}

function fullReadUrls(harness) {
  return harness.fetches.filter((url) => /\/shots\/[^/?]+$/.test(url) && !url.endsWith("/shots/latest"));
}

function latestWrites(harness) {
  const data = {};
  for (const call of harness.storageCalls) {
    if (call.type === "write") data[call.key] = call.data;
  }
  return data;
}

function restoreStorage(harness, data) {
  const keys = [...new Set(harness.storageCalls.filter((call) => call.type === "read").map((call) => call.key))];
  for (const key of keys) {
    harness.plugin.onEvent({
      name: "storageRead",
      payload: { key, value: Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null },
    });
  }
}

function withoutStatus(record) {
  delete record.workflow.machine.provenanceStatus;
  return record;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("AutoUpload toggle alone authorizes prior and future de1app imports", async () => {
  const prior = shot("de1app-1700000001", { serialNumber: "1234" });
  const off = loadPlugin({ settings: { AutoUpload: false, LengthThreshold: 0 }, shots: [prior] });
  off.plugin.onEvent({ name: "shotsImported", payload: { source: "de1app", ids: [prior.id] } });
  off.plugin.onEvent({ name: "shotStored", payload: { id: prior.id } });
  await pump();

  assert.equal(off.proxyCalls.length, 0);
  assert.equal(off.fetches.length, 0);
  assert.equal(off.nextTimerDelay, null);

  off.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: true, LengthThreshold: 0 } });
  assert.equal(off.nextTimerDelay, 0);
  assert.equal(await off.runNextTimer(), true);
  assert.deepEqual(postedIds(off), [prior.id]);
  assertShotPost(off.proxyCalls[0], { replace: false });
  assert.equal(JSON.parse(off.proxyCalls[0].options.body).machine.serialNumber, "1234");
  assert.equal(off.fetches.some((url) => url.endsWith("/machine/info")), false);
  assert.equal(Boolean(off.puts.at(-1).body.annotations.extras.uploaded_to_decent), true);

  const future = shot("de1app-1700000002", { serialNumber: "1234" });
  off.addShot(future);
  off.plugin.onEvent({ name: "shotsImported", payload: { source: "de1app", ids: [future.id] } });
  assert.equal(off.nextTimerDelay, 0);
  const fetchesBefore = off.fetches.length;
  await pump();
  assert.equal(off.fetches.length, fetchesBefore, "import receipt must not read per ID");

  assert.equal(await off.runNextTimer(), true);
  assert.deepEqual(postedIds(off), [prior.id, future.id]);
  assertShotPost(off.proxyCalls[1], { replace: false });
  assert.equal(JSON.parse(off.proxyCalls[1].options.body).machine.serialNumber, "1234");
});

test("verified prior de1app import uploads after restart without event logs", async () => {
  const persisted = shot("de1app-1700000101", { serialNumber: "4321", updatedAt: "2026-02-01T10:00:00Z" });
  const harness = loadPlugin({ settings: { AutoUpload: true, LengthThreshold: 0 }, shots: [persisted] });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  assertShotPost(harness.proxyCalls[0], { replace: false });
  const payload = JSON.parse(harness.proxyCalls[0].options.body);
  assert.equal(payload.id, persisted.id);
  assert.equal(payload.machine.serialNumber, "4321");
  assert.equal(payload.app.version, "9.9.9");
  assert.equal(harness.fetches.some((url) => url.endsWith("/machine/info")), false);
  assert.equal(Boolean(harness.puts[0].body.annotations.extras.uploaded_to_decent), true);
});

test("ineligible de1app identities fail closed without connected fallback or per-ID reads", async () => {
  const ineligible = [
    withoutStatus(shot("de1app-1700000111", { serialNumber: "6262" })),
    shot("de1app-1700000112", { serialNumber: "", provenanceStatus: "unavailable" }),
    shot("de1app-1700000113", { serialNumber: "1234", provenanceStatus: "unavailable" }),
    shot("de1app-1700000114", { serialNumber: "1234", provenanceStatus: "estimated" }),
    shot("de1app-1700000115", { capturedMachine: false }),
    shot("de1app-1700000116", { serialNumber: "" }),
    shot("de1app-1700000117", { serialNumber: "0" }),
    shot("de1app-1700000118", { serialNumber: "0000" }),
    shot("de1app-1700000119", { serialNumber: "MockDe1" }),
    shot("de1app-1700000120", { serialNumber: "12abc" }),
    shot("de1app-1700000121", { serialNumber: " 1234" }),
    shot("de1app-1700000122", { serialNumber: 1234 }),
    shot("de1app-1700000123", { serialNumber: "-42" }),
    shot("de1app-1700000124", { serialNumber: "0123" }),
    shot("de1app-1700000125", { serialNumber: "2147483648" }),
    shot("de1app-abc", { serialNumber: "1234" }),
    shot("de1app-", { serialNumber: "1234" }),
    shot("de1app-12x", { serialNumber: "1234" }),
  ];
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: ineligible,
    registeredSerials: ["6262", "1234", "9999"],
  });
  harness.plugin.onEvent({ name: "shotsImported", payload: { source: "de1app", ids: ineligible.map((item) => item.id) } });
  assert.equal(harness.fetches.length, 0, "batch receipt must do no reads");
  assert.equal(harness.nextTimerDelay, 0);
  assert.equal(await harness.runNextTimer(), true);

  assert.equal(harness.machineListCalls.length, 0, "invalid identity summaries skip the ownership lookup");
  assert.equal(harness.proxyCalls.length, 0, "ineligible imported identities must not be posted");
  assert.equal(harness.puts.length, 0, "missing identity must not be marked uploaded or rejected");
  assert.equal(fullReadUrls(harness).length, 0, "summaries known ineligible must not trigger per-ID full reads");
  assert.equal(harness.fetches.some((url) => url.endsWith("/machine/info")), false, "must not use connected machine");

  const fetchesBefore = harness.fetches.length;
  harness.plugin.onEvent({ name: "shotUpdated", payload: { id: "de1app-abc", patch: { annotations: { espressoNotes: "x" } } } });
  await pump();
  assert.equal(harness.fetches.length, fetchesBefore, "malformed reserved shotUpdated fails closed without fetch");
  assert.equal(harness.proxyCalls.length, 0);
});

test("canonical de1app firmware serial bounds apply only to imports", async () => {
  const maxImport = shot("de1app-1700000126", { serialNumber: "2147483647" });
  const overflowLive = shot("live-overflow", { serialNumber: "2147483648" });
  const leadingZeroLive = shot("live-leading-zero", { serialNumber: "0123" });
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [maxImport, overflowLive, leadingZeroLive],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 3);
  const ids = new Set(postedIds(harness));
  assert.equal(ids.has(maxImport.id), true, "max canonical de1app serial must upload");
  assert.equal(ids.has(overflowLive.id), true, "non-import overflow behavior unchanged");
  assert.equal(ids.has(leadingZeroLive.id), true, "non-import leading zero behavior unchanged");
  const payloads = harness.proxyCalls.map((call) => JSON.parse(call.options.body));
  assert.equal(payloads.find((payload) => payload.id === maxImport.id).machine.serialNumber, "2147483647");
});

test("unlinked imported serial uses existing ownership pause without rejection", async () => {
  const unlinked = shot("de1app-1700000131", { serialNumber: "2222" });
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [unlinked],
    registeredSerials: ["1111"],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.machineListCalls.length, 1);
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(harness.puts.length, 0);
  assert.equal(harness.fetches.some((url) => url.endsWith("/machine/info")), false);
  const status = JSON.parse((await harness.plugin.__httpRequestHandler({ endpoint: "status" })).body);
  assert.deepEqual(status.pausedSerials, ["2222"]);
  assert.equal(harness.emits.filter((event) => event.name === "uploadPaused").length, 1);

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.machineListCalls.length, 1);
  assert.equal(harness.proxyCalls.length, 0);
});

test("later persisted attribution makes a blocked import eligible without trusting the patch", async () => {
  const id = "de1app-1700000141";
  const blocked = shot(id, { serialNumber: "", provenanceStatus: "unavailable" });
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [blocked],
    registeredSerials: ["1234", "9999"],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(fullReadUrls(harness).length, 0);

  harness.plugin.onEvent({
    name: "shotUpdated",
    payload: { id, patch: { workflow: { machine: { provenanceStatus: "captured", serialNumber: "1234" } } } },
  });
  await pump();
  assert.equal(harness.proxyCalls.length, 0, "patch alone must not make the import eligible");

  harness.updateShot(id, shot(id, { serialNumber: "1234", provenanceStatus: "captured" }));
  harness.plugin.onEvent({
    name: "shotUpdated",
    payload: { id, patch: { workflow: { machine: { provenanceStatus: "unavailable" } } } },
  });
  await pump();

  assert.equal(harness.proxyCalls.length, 1);
  assertShotPost(harness.proxyCalls[0], { replace: false });
  assert.equal(JSON.parse(harness.proxyCalls[0].options.body).machine.serialNumber, "1234");
  assert.equal(harness.fetches.some((url) => url.endsWith("/machine/info")), false);
  assert.equal(Boolean(harness.puts.at(-1).body.annotations.extras.uploaded_to_decent), true);
});

test("note edits synchronize de1app imports as replacements on the original serial across restart", async () => {
  const id = "de1app-1700000151";
  const rev1 = "2026-03-01T10:00:00Z";
  const rev2 = "2026-03-01T10:05:00Z";
  const rev3 = "2026-03-01T10:10:00Z";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "1234", updatedAt: rev1 })],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  assertShotPost(harness.proxyCalls[0], { replace: false });

  harness.updateShot(id, shot(id, { serialNumber: "1234", espressoNotes: "edited note", updatedAt: rev2 }));
  harness.plugin.onEvent({
    name: "shotUpdated",
    payload: { id, patch: { annotations: { espressoNotes: "edited note" } } },
  });
  await pump();

  assert.equal(harness.proxyCalls.length, 2);
  assertShotPost(harness.proxyCalls[1], { replace: true });
  const replacement = JSON.parse(harness.proxyCalls[1].options.body);
  assert.equal(replacement.annotations.espressoNotes, "edited note");
  assert.equal(replacement.machine.serialNumber, "1234");

  const storage = latestWrites(harness);
  const restarted = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "1234", uploaded: true, espressoNotes: "edited again", updatedAt: rev3 })],
  });
  restoreStorage(restarted, storage);
  assert.equal(await restarted.runNextTimer(), true);
  assert.equal(restarted.proxyCalls.length, 1);
  assertShotPost(restarted.proxyCalls[0], { replace: true });
  const restartedPayload = JSON.parse(restarted.proxyCalls[0].options.body);
  assert.equal(restartedPayload.annotations.espressoNotes, "edited again");
  assert.equal(restartedPayload.machine.serialNumber, "1234");
});

test("conflicting previous uploaded serial blocks replacement after edits, toggles and restart", async () => {
  const id = "de1app-1700000161";
  const rev1 = "2026-04-01T10:00:00Z";
  const rev2 = "2026-04-01T10:05:00Z";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "1234", updatedAt: rev1 })],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);

  harness.updateShot(id, shot(id, { serialNumber: "5678", espressoNotes: "conflicting edit", updatedAt: rev2 }));
  harness.plugin.onEvent({
    name: "shotUpdated",
    payload: { id, patch: { annotations: { espressoNotes: "conflicting edit" } } },
  });
  await pump();
  assert.equal(harness.proxyCalls.length, 1, "conflicting serial must not be uploaded");

  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: false, LengthThreshold: 0 } });
  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: true, LengthThreshold: 0 } });
  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1, "toggling AutoUpload must not release the blocked snapshot");

  const storage = latestWrites(harness);
  const restarted = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "5678", uploaded: true, espressoNotes: "conflicting edit", updatedAt: rev2 })],
  });
  restoreStorage(restarted, storage);
  assert.equal(await restarted.runNextTimer(), true);
  assert.equal(restarted.proxyCalls.length, 0);
  assert.equal(fullReadUrls(restarted).length, 0, "conflicting import summary must not be fully read");
});

test("queued replacement is not uploaded after disabling and later conflicting re-attribution", async () => {
  const id = "de1app-1700000166";
  const rev1 = "2026-04-02T10:00:00Z";
  const rev2 = "2026-04-02T10:05:00Z";
  const rev3 = "2026-04-02T10:10:00Z";
  const harness = loadPlugin({
    settings: { AutoUpload: false, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "1234", uploaded: true, updatedAt: rev1 })],
    registeredSerials: ["1234", "5678", "9999"],
  });
  harness.plugin.onEvent({
    name: "storageRead",
    payload: { key: "uploadedMachines", value: { [id]: { serialNumber: "1234", model: "DE1Pro", firmwareVersion: "1352" } } },
  });

  harness.updateShot(id, shot(id, { serialNumber: "1234", uploaded: true, espressoNotes: "queued edit", updatedAt: rev2 }));
  harness.plugin.onEvent({ name: "shotUpdated", payload: { id, patch: { annotations: { espressoNotes: "queued edit" } } } });
  await pump();
  assert.equal(harness.proxyCalls.length, 0, "edit intent while off is queued, not posted");
  assert.equal(harness.nextTimerDelay, null);

  harness.updateShot(id, shot(id, { serialNumber: "5678", uploaded: true, espressoNotes: "conflicting edit", updatedAt: rev3 }));
  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: true, LengthThreshold: 0 } });
  assert.equal(await harness.runNextTimer(), true);
  await pump();

  assert.equal(harness.proxyCalls.length, 0, "old blocked snapshot must not upload after re-attribution");
  const pendingWrites = harness.storageCalls
    .filter((call) => call.type === "write" && call.key === "pendingReplacementShotIds")
    .map((call) => call.data);
  assert.deepEqual(Array.from(pendingWrites.at(-1) || []), [], "conflicting pending replacement is cleared, not retried forever");
});

test("manual latest upload works with AutoUpload off and skips ineligible imports without fallback", async () => {
  const eligible = shot("de1app-1700000171", { serialNumber: "1234" });
  const off = loadPlugin({ settings: { AutoUpload: false, LengthThreshold: 0 }, shots: [eligible] });
  assert.equal(off.nextTimerDelay, null);

  const response = await off.plugin.__httpRequestHandler({ endpoint: "upload" });
  const body = JSON.parse(response.body);
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.id, eligible.id);
  assert.equal(off.proxyCalls.length, 1);
  assertShotPost(off.proxyCalls[0], { replace: false });
  assert.equal(JSON.parse(off.proxyCalls[0].options.body).machine.serialNumber, "1234");
  assert.equal(off.fetches.some((url) => url.endsWith("/machine/info")), false);

  const ineligible = [
    shot("de1app-1700000172", { serialNumber: "", provenanceStatus: "unavailable" }),
    withoutStatus(shot("de1app-1700000173", { serialNumber: "1234" })),
    shot("de1app-1700000174", { serialNumber: "0" }),
    shot("de1app-abc", { serialNumber: "1234" }),
  ];
  for (const item of ineligible) {
    const harness = loadPlugin({ settings: { AutoUpload: false, LengthThreshold: 0 }, shots: [item] });
    const manual = await harness.plugin.__httpRequestHandler({ endpoint: "upload" });
    const parsed = JSON.parse(manual.body);
    assert.equal(manual.status, 200, `manual ${item.id}`);
    assert.equal(parsed.ok, false, `manual ${item.id} must report skipped`);
    assert.equal(parsed.skipped, true, `manual ${item.id} skipped flag`);
    assert.equal(harness.proxyCalls.length, 0, `manual ${item.id} must not post`);
    assert.equal(harness.fetches.some((url) => url.endsWith("/machine/info")), false, `manual ${item.id} no connected fallback`);
    assert.equal(harness.puts.length, 0, `manual ${item.id} no markers`);
  }
});

test("mismatched persisted de1app id fails closed across manual, edit and automatic routes", async () => {
  const id = "de1app-1700000231";
  const other = "de1app-1700000232";
  const original = shot(id);
  const replacement = shot(other);
  const shots = [original];
  const harness = loadPlugin({ settings: { AutoUpload: true, LengthThreshold: 0 }, shots });
  harness.updateShot(id, replacement);
  shots[0] = original;

  const manual = await harness.plugin.__httpRequestHandler({ endpoint: "upload" }).then((response) => JSON.parse(response.body));
  assert.equal(manual.skipped, true, "manual request must not post a different persisted import ID");
  harness.plugin.onEvent({ name: "shotUpdated", payload: { id, patch: { annotations: { espressoNotes: "edit" } } } });
  await pump();
  assert.equal(await harness.runNextTimer(), true);
  await pump();
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(harness.puts.length, 0);
});

test("transient import retry re-evaluates persisted identity and fresh attribution reconciles later", async () => {
  const id = "de1app-1700000233";
  const rev1 = "2026-05-01T10:00:00Z";
  const rev2 = "2026-05-01T11:00:00Z";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { updatedAt: rev1 })],
    registeredSerials: ["6262", "7000", "9999"],
    responseStatuses: [503, 200],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  assert.equal(JSON.parse(harness.proxyCalls[0].options.body).machine.serialNumber, "6262");
  harness.updateShot(id, shot(id, { updatedAt: rev2, serialNumber: "7000" }));

  assert.equal(await harness.runNextTimer(), true);
  await pump();
  assert.equal(harness.proxyCalls.length, 1, "stale serial must not be sent on retry");

  assert.equal(await harness.runNextTimer(), true);
  await pump();
  assert.equal(harness.proxyCalls.length, 2);
  assert.equal(JSON.parse(harness.proxyCalls[1].options.body).machine.serialNumber, "7000");
});

test("persisted import identity is rechecked after ownership lookup yields", async () => {
  const id = "de1app-1700000234";
  const rev1 = "2026-05-02T10:00:00Z";
  const rev2 = "2026-05-02T11:00:00Z";
  const lookup = deferred();
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { updatedAt: rev1 })],
    machineListResponses: [lookup.promise],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.machineListCalls.length, 1);
  assert.equal(harness.proxyCalls.length, 0);
  harness.updateShot(id, shot(id, { updatedAt: rev2, provenanceStatus: "unavailable", serialNumber: "" }));
  lookup.resolve({ status: 200, body: "6262 DE-DE1PRO" });
  await pump();

  assert.equal(harness.proxyCalls.length, 0, "old snapshot must not post after persisted evidence is removed");
  assert.equal(harness.puts.length, 0);
});

test("overlapping automatic and manual import upload posts the import only once", async () => {
  const id = "de1app-1700000235";
  const first = deferred();
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id)],
    beforeProxy: (callNumber) => callNumber === 1 ? first.promise : undefined,
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  const manual = harness.plugin.__httpRequestHandler({ endpoint: "upload" });
  await pump();
  first.resolve();
  await manual;
  await pump();
  assert.equal(harness.proxyCalls.length, 1, "overlapping entry points must not POST twice");
});

test("previously uploaded import without confirmed original serial cannot replace or repost", async () => {
  const id = "de1app-1700000236";
  const rev1 = "2026-05-03T10:00:00Z";
  const rev2 = "2026-05-03T11:00:00Z";
  const edit = (harness) => harness.plugin.onEvent({
    name: "shotUpdated",
    payload: { id, patch: { annotations: { espressoNotes: "edit" } } },
  });

  const markerOnly = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { uploaded: true, updatedAt: rev2 })],
  });
  edit(markerOnly);
  await pump();
  assert.equal(markerOnly.proxyCalls.length, 0, "replacement must retain a confirmed original serial");
  assert.equal(markerOnly.puts.length, 0, "missing identity must not be marked rejected");

  const pending = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { uploaded: true, updatedAt: rev2 })],
  });
  pending.plugin.onEvent({ name: "storageRead", payload: { key: "pendingReplacementShotIds", value: [id] } });
  assert.equal(await pending.runNextTimer(), true);
  await pump();
  assert.equal(pending.proxyCalls.length, 0);
  assert.equal(pending.puts.length, 0);

  const revisionOnly = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { updatedAt: rev2 })],
  });
  revisionOnly.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: { [id]: rev1 } } });
  edit(revisionOnly);
  await pump();
  assert.equal(revisionOnly.proxyCalls.length, 0, "revision cache alone cannot establish replacement identity");
  assert.equal(revisionOnly.puts.length, 0);

  const lastUploadedOnly = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "7000", updatedAt: rev2 })],
  });
  lastUploadedOnly.plugin.onEvent({ name: "storageRead", payload: { key: "lastUploadedShot", value: id } });
  assert.equal(await lastUploadedOnly.runNextTimer(), true);
  await pump();
  assert.equal(lastUploadedOnly.proxyCalls.length, 0, "lastUploadedShot is prior-upload evidence, not a serial");
  assert.equal(fullReadUrls(lastUploadedOnly).length, 0);
  assert.equal(lastUploadedOnly.puts.length, 0);
  const lastUploadedManual = await lastUploadedOnly.plugin.__httpRequestHandler({ endpoint: "upload" })
    .then((response) => JSON.parse(response.body));
  assert.equal(lastUploadedManual.skipped, true);
  assert.equal(lastUploadedOnly.proxyCalls.length, 0);
});

test("repeated shotUpdated and pending reconciliation do not repost a synced import revision", async () => {
  const id = "de1app-1700000237";
  const rev1 = "2026-05-04T10:00:00Z";
  const rev2 = "2026-05-04T11:00:00Z";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { updatedAt: rev1 })],
  });
  const edit = (h) => h.plugin.onEvent({
    name: "shotUpdated",
    payload: { id, patch: { annotations: { espressoNotes: "edit" } } },
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  harness.updateShot(id, shot(id, { updatedAt: rev2, espressoNotes: "edit" }));
  edit(harness);
  await pump();
  assert.equal(harness.proxyCalls.length, 2);
  edit(harness);
  await pump();
  assert.equal(harness.proxyCalls.length, 2, "same synced revision must not be replaced twice");

  const storage = latestWrites(harness);
  const pending = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { uploaded: true, updatedAt: rev2, espressoNotes: "edit" })],
  });
  restoreStorage(pending, storage);
  pending.plugin.onEvent({ name: "storageRead", payload: { key: "pendingReplacementShotIds", value: [id] } });
  assert.equal(await pending.runNextTimer(), true);
  await pump();
  assert.equal(pending.proxyCalls.length, 0, "pending reconciliation must not repost a synced revision");
});

test("AutoUpload OFF then ON invalidates an already scheduled import retry", async () => {
  const id = "de1app-1700000238";
  const rev1 = "2026-05-05T10:00:00Z";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { updatedAt: rev1 })],
    responseStatuses: [503, 200],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: false, LengthThreshold: 0 } });
  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: true, LengthThreshold: 0 } });

  assert.equal(await harness.runNextTimer(), true);
  await pump();
  assert.equal(harness.proxyCalls.length, 1, "retry scheduled before switching OFF must be abandoned");
  assert.equal(await harness.runNextTimer(), true);
  await pump();
  assert.equal(harness.proxyCalls.length, 2, "new reconciliation after switching ON may send");
});

test("manual import upload stays independent while automatic live work unwinds after OFF", async () => {
  const live = shot("live-600");
  const id = "de1app-1700000239";
  const first = deferred();
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [live, shot(id)],
    beforeProxy: (callNumber) => callNumber === 1 ? first.promise : undefined,
  });

  harness.plugin.onEvent({ name: "shotStored", payload: { id: live.id } });
  await pump();
  assert.equal(harness.proxyCalls.length, 1);
  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: false, LengthThreshold: 0 } });
  const result = await harness.plugin.__httpRequestHandler({ endpoint: "upload" }).then((response) => JSON.parse(response.body));
  first.resolve();
  await pump();

  assert.equal(result.ok, true, "explicit import must not inherit automatic live opt-out");
  assert.deepEqual(postedIds(harness), [live.id, id]);
});

test("mock-marked imported replacement is skipped from summary without full fetch", async () => {
  const id = "de1app-1700000241";
  const rev1 = "2026-05-06T10:00:00Z";
  const rev2 = "2026-05-06T11:00:00Z";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { uploaded: true, mockDeviceSkipped: true, updatedAt: rev2, espressoNotes: "edited" })],
  });
  harness.plugin.onEvent({
    name: "storageRead",
    payload: { key: "uploadedMachines", value: { [id]: { serialNumber: "6262", model: "DE1Pro", firmwareVersion: "1352" } } },
  });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: { [id]: rev1 } } });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(fullReadUrls(harness).length, 0, "mock-marked replacement summary must not be fully read");
  assert.equal(harness.puts.length, 0);
});

test("shotsImported only wakes reconciliation for de1app source without reading payload IDs", async () => {
  const id = "de1app-1700000242";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id)],
    deferStorageReads: true,
  });

  harness.plugin.onEvent({ name: "shotsImported", payload: { source: "other", ids: [id] } });
  assert.equal(harness.nextTimerDelay, 1000, "non-de1app source must not wake reconciliation");
  harness.plugin.onEvent({
    name: "shotsImported",
    payload: { source: "de1app", ids: ["de1app-9999999999"] },
  });
  assert.equal(harness.nextTimerDelay, 0, "de1app source wakes bounded reconciliation");
  assert.equal(harness.fetches.length, 0, "batch receipt must not read payload IDs");

  harness.plugin.onEvent({ name: "storageRead", payload: { key: "lastUploadedShot", value: null } });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedMachines", value: null } });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: null } });
  assert.equal(await harness.runNextTimer(), true);
  assert.deepEqual(postedIds(harness), [id]);
});

test("import startup waits for outstanding history restoration and wakes when complete", async () => {
  const id = "de1app-1700000270";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "1234" })],
    deferStorageReads: true,
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(fullReadUrls(harness).length, 0, "pending restoration must skip import summaries");
  const manual = await harness.plugin.__httpRequestHandler({ endpoint: "upload" })
    .then((response) => JSON.parse(response.body));
  assert.equal(manual.skipped, true, "manual import must fail closed while history is outstanding");
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(fullReadUrls(harness).length, 0);

  harness.plugin.onEvent({ name: "storageRead", payload: { key: "lastUploadedShot", value: null } });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedMachines", value: null } });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: null } });
  assert.equal(harness.nextTimerDelay, 0, "completing history restoration wakes reconciliation");
  assert.equal(await harness.runNextTimer(), true);
  assert.deepEqual(postedIds(harness), [id]);
});

test("delayed startup history keeps a conflicting import blocked after restoration", async () => {
  const id = "de1app-1700000271";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "7000", updatedAt: "2026-06-02T10:00:00Z" })],
    registeredSerials: ["6262", "7000", "9999"],
    deferStorageReads: true,
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(fullReadUrls(harness).length, 0);
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "lastUploadedShot", value: id } });
  harness.plugin.onEvent({
    name: "storageRead",
    payload: { key: "uploadedMachines", value: { [id]: { serialNumber: "6262", model: "DE1Pro", firmwareVersion: "1352" } } },
  });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: null } });
  assert.equal(await harness.runNextTimer(), true);
  await pump();
  assert.equal(harness.proxyCalls.length, 0, "restored original serial conflicts with current attribution");
  assert.equal(fullReadUrls(harness).length, 0);
});

test("late restored upload history blocks conflicting import after ownership yield", async () => {
  const id = "de1app-1700000272";
  const lookup = deferred();
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "7000", updatedAt: "2026-06-03T10:00:00Z" })],
    registeredSerials: ["6262", "7000", "9999"],
    machineListResponses: [lookup.promise],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.machineListCalls.length, 1);
  assert.equal(harness.proxyCalls.length, 0);
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "lastUploadedShot", value: id } });
  harness.plugin.onEvent({
    name: "storageRead",
    payload: { key: "uploadedMachines", value: { [id]: { serialNumber: "6262", model: "DE1Pro", firmwareVersion: "1352" } } },
  });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: null } });
  lookup.resolve({ status: 200, body: "6262 DE-DE1PRO\n7000 DE-DE1PRO" });
  await pump();

  assert.equal(harness.proxyCalls.length, 0, "late history must block the stale initial upload after awaits");
});

test("import pause follows the validated current serial and preserves the original pause", async () => {
  const id = "de1app-1700000273";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "6262" })],
    registeredSerials: ["7000", "9999"],
  });
  const status = async () => JSON.parse((await harness.plugin.__httpRequestHandler({ endpoint: "status" })).body);

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 0);
  assert.deepEqual((await status()).pausedSerials, ["6262"]);
  const notices = harness.emits.filter((event) => event.name === "uploadPaused").length;
  const pausedManual = await harness.plugin.__httpRequestHandler({ endpoint: "upload" })
    .then((response) => JSON.parse(response.body));
  assert.equal(pausedManual.ok, false);
  assert.equal(pausedManual.skipped, true);
  assert.match(pausedManual.error, /6262/);
  assert.equal(harness.emits.filter((event) => event.name === "uploadPaused").length, notices);

  harness.updateShot(id, shot(id, { serialNumber: "7000", espressoNotes: "corrected" }));
  harness.plugin.onEvent({
    name: "shotUpdated",
    payload: { id, patch: { annotations: { espressoNotes: "corrected" } } },
  });
  await pump();
  if (!harness.proxyCalls.length) await harness.runNextTimer();
  assert.deepEqual(
    harness.proxyCalls.map((call) => {
      const payload = JSON.parse(call.options.body);
      return [payload.id, payload.machine.serialNumber];
    }),
    [[id, "7000"]],
  );
  assert.deepEqual((await status()).pausedSerials, ["6262"], "original serial pause remains");
});

test("large same-serial paused import batch has one full read per pass total", async () => {
  const shots = Array.from({ length: 2000 }, (_, index) => shot(
    `de1app-17000${String(500 + index).padStart(5, "0")}`,
    { serialNumber: "6262" },
  ));
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots,
    registeredSerials: ["9999"],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(fullReadUrls(harness).length, 1, "only the first unlinked serial summary loads a full record");
  assert.deepEqual(
    JSON.parse((await harness.plugin.__httpRequestHandler({ endpoint: "status" })).body).pausedSerials,
    ["6262"],
  );
  assert.equal(await harness.runNextTimer(), true);
  assert.equal(fullReadUrls(harness).length, 1, "later passes skip paused summaries without full reads");
  assert.equal(harness.proxyCalls.length, 0);
});

test("mixed 403 and linked import submissions consume the five-item pass budget", async () => {
  const shots = Array.from({ length: 6 }, (_, index) => shot(
    `de1app-170000063${index}`,
    { serialNumber: String(8000 + index) },
  ));
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots,
    responseStatuses: [403, 200, 200, 200, 200, 200],
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 5, "one pass submits at most five items including HTTP 403");
  assert.deepEqual(postedIds(harness), shots.slice(-5).reverse().map((item) => item.id));
  const status = JSON.parse((await harness.plugin.__httpRequestHandler({ endpoint: "status" })).body);
  assert.deepEqual(status.pausedSerials, ["8005"]);
});

test("import skipped on retry still consumes one five-item pass budget item", async () => {
  const shots = Array.from({ length: 6 }, (_, index) => shot(
    `de1app-170000064${index}`,
    { serialNumber: String(8100 + index) },
  ));
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots,
    responseStatuses: [503, 200, 200, 200, 200, 200],
  });
  const first = shots[5];

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  harness.updateShot(first.id, shot(first.id, { serialNumber: "8106", updatedAt: "2026-06-04T10:00:00Z" }));
  assert.equal(await harness.runNextTimer(), true);
  for (let i = 0; i < 3; i += 1) await pump();

  assert.equal(harness.proxyCalls.length, 5, "import that reached proxy then skipped on retry counts once");
  const ids = postedIds(harness);
  assert.equal(ids.length, 5);
  assert.equal(ids[0], first.id);
  assert.equal(new Set(ids).size, 5);
});

test("live shot arriving during an in-flight import uploads once without duplication", async () => {
  const importA = shot("de1app-1700000651");
  const importB = shot("de1app-1700000652");
  const first = deferred();
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [importA, importB],
    beforeProxy: (callNumber) => callNumber === 1 ? first.promise : undefined,
  });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  const live = shot("live-during-import");
  harness.addShot(live);
  harness.plugin.onEvent({ name: "shotStored", payload: { id: live.id } });
  await pump();
  assert.equal(harness.proxyCalls.length, 1, "live shot waits while import POST is in flight");
  first.resolve();
  for (let i = 0; i < 5; i += 1) await pump();

  const ids = postedIds(harness);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3);
  assert.equal(ids[1], live.id, "live shot is the next POST after the in-flight import");
  assert.equal(ids.filter((id) => id === live.id).length, 1);
  assert.equal(ids.includes(importA.id), true);
  assert.equal(ids.includes(importB.id), true);
});

test("intervening live success preserves last-upload-only import evidence across restart", async () => {
  const importId = "de1app-1700000810";
  const liveId = "live-after-restore-810";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(importId, { serialNumber: "7000" }), shot(liveId, { serialNumber: "9999" })],
    registeredSerials: ["6262", "7000", "9999"],
  });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "lastUploadedShot", value: importId } });

  assert.equal(await harness.runNextTimer(), true);
  await pump();
  assert.deepEqual(postedIds(harness), [liveId], "live uploads first and import remains blocked");
  const persisted = latestWrites(harness);
  assert.equal(persisted.lastUploadedShot, liveId);
  assert.equal(Object.prototype.hasOwnProperty.call(persisted.uploadedMachines, importId), true);
  assert.equal(persisted.uploadedMachines[importId], null);
  assert.equal(persisted.uploadedMachines[liveId].serialNumber, "9999");

  const restarted = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(importId, { serialNumber: "7000" })],
    registeredSerials: ["6262", "7000", "9999"],
  });
  restoreStorage(restarted, persisted);
  assert.equal(await restarted.runNextTimer(), true);
  await pump();
  assert.equal(restarted.proxyCalls.length, 0, "restored evidence survives live pointer advance and restart");
});

test("live success before delayed history restoration preserves merged maps across restart", async () => {
  const importId = "de1app-1700000811";
  const liveId = "live-delayed-811";
  const revImport = "2026-07-01T10:00:00Z";
  const revLive = "2026-07-01T10:05:00Z";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [
      shot(importId, { serialNumber: "7000", updatedAt: revImport }),
      shot(liveId, { serialNumber: "9999", updatedAt: revLive }),
    ],
    registeredSerials: ["6262", "7000", "9999"],
    deferStorageReads: true,
  });
  const historyWrites = () => harness.storageCalls.filter((call) => (
    call.type === "write" && ["uploadedMachines", "uploadedRevisions", "lastUploadedShot"].includes(call.key)
  ));

  harness.plugin.onEvent({ name: "shotStored", payload: { id: liveId } });
  await pump();
  assert.equal(harness.proxyCalls.length, 1, "live POST must not wait for history restoration");
  assert.equal(JSON.parse(harness.proxyCalls[0].options.body).id, liveId);
  assert.equal(historyWrites().length, 0, "history writes stay deferred while reads are outstanding");

  harness.plugin.onEvent({ name: "storageRead", payload: { key: "lastUploadedShot", value: importId } });
  harness.plugin.onEvent({
    name: "storageRead",
    payload: { key: "uploadedMachines", value: { [importId]: { serialNumber: "6262", model: "DE1Pro", firmwareVersion: "1352" } } },
  });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: { [importId]: revImport } } });
  await pump();

  assert.deepEqual(
    historyWrites().map((call) => call.key),
    ["uploadedMachines", "uploadedRevisions", "lastUploadedShot"],
    "merged maps flush before the restored evidence is superseded by the live pointer",
  );
  const persisted = latestWrites(harness);
  assert.equal(persisted.uploadedMachines[importId].serialNumber, "6262");
  assert.equal(persisted.uploadedMachines[liveId].serialNumber, "9999");
  assert.equal(persisted.uploadedRevisions[importId], revImport);
  assert.equal(persisted.uploadedRevisions[liveId], revLive);
  assert.equal(persisted.lastUploadedShot, liveId);

  const restarted = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(importId, { serialNumber: "7000" })],
    registeredSerials: ["6262", "7000", "9999"],
  });
  restoreStorage(restarted, persisted);
  assert.equal(await restarted.runNextTimer(), true);
  await pump();
  assert.equal(restarted.proxyCalls.length, 0, "merged persisted history must block conflicting attribution after restart");
});

test("revisionless import edit during delayed restoration re-evaluates persisted record", async () => {
  const id = "de1app-1700000812";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "6262", uploaded: true, espressoNotes: "old" })],
    registeredSerials: ["6262", "9999"],
    deferStorageReads: true,
  });

  harness.updateShot(id, shot(id, { serialNumber: "6262", uploaded: true, espressoNotes: "new note" }));
  harness.plugin.onEvent({ name: "shotUpdated", payload: { id, patch: { annotations: { espressoNotes: "new note" } } } });
  harness.plugin.onEvent({ name: "shotUpdated", payload: { id, patch: { annotations: { espressoNotes: "new note" } } } });
  await pump();
  assert.equal(harness.proxyCalls.length, 0, "edit waits for restoration");

  harness.plugin.onEvent({ name: "storageRead", payload: { key: "lastUploadedShot", value: id } });
  harness.plugin.onEvent({
    name: "storageRead",
    payload: { key: "uploadedMachines", value: { [id]: { serialNumber: "6262", model: "DE1Pro", firmwareVersion: "1352" } } },
  });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: null } });
  for (let i = 0; i < 4; i += 1) await pump();
  if (!harness.proxyCalls.length) await harness.runNextTimer();
  await pump();

  assert.equal(harness.proxyCalls.length, 1, "replayed revisionless edit must upload after readiness");
  assert.equal(harness.proxyCalls[0].options.query.replace, "1");
  const payload = JSON.parse(harness.proxyCalls[0].options.body);
  assert.equal(payload.id, id);
  assert.equal(payload.annotations.espressoNotes, "new note");
  assert.equal(payload.machine.serialNumber, "6262");
});

test("revisionless import edit during delayed restoration fails closed on conflicting serial", async () => {
  const id = "de1app-1700000813";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "7000", uploaded: true, espressoNotes: "conflict edit" })],
    registeredSerials: ["6262", "7000", "9999"],
    deferStorageReads: true,
  });

  harness.plugin.onEvent({ name: "shotUpdated", payload: { id, patch: { annotations: { espressoNotes: "conflict edit" } } } });
  await pump();
  assert.equal(harness.proxyCalls.length, 0);
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "lastUploadedShot", value: id } });
  harness.plugin.onEvent({
    name: "storageRead",
    payload: { key: "uploadedMachines", value: { [id]: { serialNumber: "6262", model: "DE1Pro", firmwareVersion: "1352" } } },
  });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: null } });
  for (let i = 0; i < 4; i += 1) await pump();
  if (!harness.proxyCalls.length) await harness.runNextTimer();
  await pump();

  assert.equal(harness.proxyCalls.length, 0, "conflicting revisionless edit must not post");
  assert.equal(harness.puts.length, 0);
});

test("paused confirmed original serial skips pending import replacement without full reads", async () => {
  const id = "de1app-1700000814";
  const rev1 = "2026-07-02T10:00:00Z";
  const rev2 = "2026-07-02T10:05:00Z";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "2222", uploaded: true, updatedAt: rev1, espressoNotes: "old" })],
    registeredSerials: ["9999"],
  });
  harness.plugin.onEvent({
    name: "storageRead",
    payload: { key: "uploadedMachines", value: { [id]: { serialNumber: "2222", model: "DE1Pro", firmwareVersion: "1352" } } },
  });
  harness.plugin.onEvent({ name: "storageRead", payload: { key: "uploadedRevisions", value: { [id]: rev1 } } });
  harness.updateShot(id, shot(id, { serialNumber: "2222", uploaded: true, updatedAt: rev2, espressoNotes: "edited" }));

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(fullReadUrls(harness).length, 1);
  const status = JSON.parse((await harness.plugin.__httpRequestHandler({ endpoint: "status" })).body);
  assert.deepEqual(status.pausedSerials, ["2222"]);

  harness.plugin.onEvent({ name: "storageRead", payload: { key: "pendingReplacementShotIds", value: [id] } });
  assert.equal(await harness.runNextTimer(), true);
  await pump();
  assert.equal(fullReadUrls(harness).length, 1, "paused pending replacement must skip without another full read");
  assert.equal(await harness.runNextTimer(), true);
  assert.equal(fullReadUrls(harness).length, 1);
  assert.equal(harness.proxyCalls.length, 0);
});

test("legacy per-shot shotStored import events only wake bounded reconciliation", async () => {
  const valid = shot("de1app-1700000181", { serialNumber: "1234" });
  const bad = shot("de1app-1700000182", { serialNumber: "", provenanceStatus: "unavailable" });
  const malformed = shot("de1app-bad", { serialNumber: "1234" });
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [valid, bad, malformed],
  });

  harness.plugin.onEvent({ name: "shotStored", payload: { id: valid.id } });
  harness.plugin.onEvent({ name: "shotStored", payload: { id: bad.id } });
  harness.plugin.onEvent({ name: "shotStored", payload: { id: malformed.id } });
  await pump();

  assert.equal(harness.fetches.length, 0, "per-shot import receipt must not read or post");
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(harness.nextTimerDelay, 0);

  assert.equal(await harness.runNextTimer(), true);
  assert.deepEqual(postedIds(harness), [valid.id]);
  assertShotPost(harness.proxyCalls[0], { replace: false });
  assert.equal(harness.fetches.some((url) => url.endsWith("/machine/info")), false);
});

test("concurrent live plus repeated 2,000-shot import stays bounded with no duplicates", async () => {
  const imports = Array.from({ length: 2000 }, (_, index) => shot(`de1app-17000${String(index).padStart(5, "0")}`, {
    serialNumber: "6262",
  }));
  const live = shot("live-1", { serialNumber: "6262" });
  const firstImport = deferred();
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [...imports, live],
    beforeProxy: (callNumber) => callNumber === 2 ? firstImport.promise : undefined,
  });
  const allImportIds = imports.map((item) => item.id);

  for (let i = 0; i < 3; i += 1) {
    harness.plugin.onEvent({ name: "shotsImported", payload: { source: "de1app", ids: allImportIds } });
  }
  assert.equal(harness.fetches.length, 0, "batch receipt must not fetch per ID");
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(harness.nextTimerDelay, 0);

  harness.plugin.onEvent({ name: "shotStored", payload: { id: live.id } });
  await pump();
  assert.equal(harness.proxyCalls.length, 1);
  assert.equal(postedIds(harness)[0], live.id);

  const firstPass = harness.runNextTimer();
  await firstPass;
  await pump();
  assert.equal(harness.proxyCalls.length, 2, "first bounded import POST is in flight");
  harness.plugin.onEvent({ name: "shotsImported", payload: { source: "de1app", ids: allImportIds } });
  firstImport.resolve();
  for (let i = 0; i < 4; i += 1) await pump();

  const firstPassIds = postedIds(harness);
  assert.equal(firstPassIds.length, 6, "first pass posts live plus exactly five imports");
  const firstImportPosts = firstPassIds.filter((id) => id.startsWith("de1app-"));
  assert.equal(firstImportPosts.length, 5, "bounded import posts per pass");
  assert.equal(new Set(firstPassIds).size, firstPassIds.length, "no duplicate submissions");
  assert.equal(firstPassIds.filter((id) => id === live.id).length, 1);
  assert.equal(new Set(fullReadUrls(harness)).size, 6, "only live and five imports are fully read");
  assert.equal(harness.fetches.some((url) => url.endsWith("/machine/info")), false);
  assert.equal(harness.nextTimerDelay, 30000);

  assert.equal(await harness.runNextTimer(), true);
  await pump();
  const allPosted = postedIds(harness);
  assert.equal(allPosted.length, 11, "two passes post live plus ten imports");
  assert.equal(new Set(allPosted).size, allPosted.length, "interleaved/repeated events must not duplicate posts");
  assert.equal(allPosted.filter((id) => id === live.id).length, 1);
  assert.equal(new Set(fullReadUrls(harness)).size, 11);
});

test("transient import failure retries once and restart does not duplicate the upload", async () => {
  const id = "de1app-1700000201";
  const item = shot(id, { serialNumber: "1234" });
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [item],
    responseStatuses: [503, 200],
  });

  harness.plugin.onEvent({ name: "shotStored", payload: { id } });
  await pump();
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(harness.nextTimerDelay, 0);

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  assertShotPost(harness.proxyCalls[0], { replace: false });

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 2);
  assertShotPost(harness.proxyCalls[1], { replace: false });
  assert.equal(harness.puts.length, 1);
  assert.equal(Boolean(harness.puts[0].body.annotations.extras.uploaded_to_decent), true);

  const storage = latestWrites(harness);
  const restarted = loadPlugin({ settings: { AutoUpload: true, LengthThreshold: 0 }, shots: [item] });
  restoreStorage(restarted, storage);
  assert.equal(await restarted.runNextTimer(), true);
  assert.equal(restarted.proxyCalls.length, 0, "restart must not duplicate a stored upload");
  assert.equal(restarted.puts.length, 0);
});

test("disabling AutoUpload drops queued import work and re-enabling reconciles", async () => {
  let releaseFirst;
  const blocked = new Promise((resolve) => { releaseFirst = resolve; });
  const first = shot("de1app-1700000211", { serialNumber: "1234" });
  const second = shot("de1app-1700000212", { serialNumber: "1234" });
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [first, second],
    beforeProxy: (callNumber) => callNumber === 1 ? blocked : undefined,
  });

  harness.plugin.onEvent({ name: "shotUpdated", payload: { id: first.id, patch: { annotations: { espressoNotes: "edit" } } } });
  await pump();
  assert.equal(harness.proxyCalls.length, 1);
  harness.plugin.onEvent({ name: "shotUpdated", payload: { id: second.id, patch: { annotations: { espressoNotes: "edit" } } } });
  await pump();
  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: false, LengthThreshold: 0 } });
  releaseFirst();
  await pump();
  assert.equal(harness.proxyCalls.length, 1, "queued import must not post after disabling");

  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: true, LengthThreshold: 0 } });
  assert.equal(harness.nextTimerDelay, 0);
  assert.equal(await harness.runNextTimer(), true);
  const ids = postedIds(harness);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes(first.id));
  assert.ok(ids.includes(second.id), "re-enabling reconciles the dropped import");
});

test("disabling AutoUpload stops pending import retries and enabling resumes them", async () => {
  const id = "de1app-1700000221";
  const harness = loadPlugin({
    settings: { AutoUpload: true, LengthThreshold: 0 },
    shots: [shot(id, { serialNumber: "1234" })],
    responseStatuses: [503, 200],
  });

  harness.plugin.onEvent({ name: "shotStored", payload: { id } });
  await pump();
  assert.equal(harness.proxyCalls.length, 0);
  assert.equal(harness.nextTimerDelay, 0);

  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 1);
  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: false, LengthThreshold: 0 } });
  assert.equal(await harness.runNextTimer(), true);
  await pump();
  assert.equal(harness.proxyCalls.length, 1, "retry must stop after disabling");
  assert.equal(harness.nextTimerDelay, null);

  harness.plugin.onEvent({ name: "settingsUpdated", payload: { AutoUpload: true, LengthThreshold: 0 } });
  assert.equal(await harness.runNextTimer(), true);
  assert.equal(harness.proxyCalls.length, 2, "enabling resumes normal reconciliation");
  assert.equal(Boolean(harness.puts.at(-1).body.annotations.extras.uploaded_to_decent), true);
});
