import { test } from "node:test";
import assert from "node:assert/strict";
import { coreText } from "../dist/i18n/messages.js";
import { workspaceFolderReadRequest, workspaceFolderOutsideRoots } from "../dist/workspace/folder-reference.js";
import { call, reply, scripted, send, setup } from "./helpers/recent-conversation.mjs";

test("an explicit folder outside both granted roots can be recognized without filesystem access", () => {
  const roots = ["/fixture/home", "/fixture/workspace"];
  assert.equal(workspaceFolderOutsideRoots("/fixture/home2/notes 裡面有記憶，請讀取", roots), true);
  assert.equal(workspaceFolderOutsideRoots('Read "/fixture/Private Notes"', roots), true);
  assert.equal(workspaceFolderOutsideRoots(String.raw`Read D:\Projects\notes`, [String.raw`C:\Workspace`]), true);
  assert.equal(workspaceFolderOutsideRoots(String.raw`Read C:\Workspace\Notes`, [String.raw`c:\workspace`]), false);
  assert.equal(workspaceFolderOutsideRoots("Read /fixture/home/notes", roots), false);
  assert.equal(workspaceFolderOutsideRoots("Read /fixture/workspace", roots), false);
  assert.equal(workspaceFolderOutsideRoots("Use /fixture/home/notes and /fixture/other/notes", roots), false);
  assert.equal(workspaceFolderOutsideRoots("Read https://example.com/notes", roots), false);
  assert.equal(workspaceFolderOutsideRoots("/continue", roots), false);
  assert.equal(workspaceFolderOutsideRoots("Read ../outside/notes", roots), false);
  assert.equal(workspaceFolderOutsideRoots("請讀取「/fixture/Team Notes/notes」", ["/fixture/Team Notes"]), false);
  assert.equal(workspaceFolderOutsideRoots("請讀取資料夾：/fixture/External/project", roots), true);
  assert.equal(workspaceFolderOutsideRoots("請比較 /fixture/External/project，另查：/fixture/workspace/notes", roots), false);
  assert.equal(workspaceFolderOutsideRoots("請讀取 /fixture/External/project、/fixture/workspace/notes 裡面的 SEO 資料", roots), false);
  assert.equal(workspaceFolderOutsideRoots("https://example.invalid/items:/fixture/External/project summarize the SEO notes", roots), false);
  assert.equal(workspaceFolderOutsideRoots("https://example.invalid/O'Reilly:/fixture/External/project summarize the SEO notes", roots), false);
  assert.equal(workspaceFolderOutsideRoots("手冊：https://example.invalid/O'Reilly。請讀取：/fixture/External/project 裡面的 SEO 資料。", roots), true);
  assert.equal(workspaceFolderOutsideRoots("At https://example.invalid/版本。/fixture/External/project please summarize SEO and ASO.", roots), false);
  assert.equal(workspaceFolderOutsideRoots("請讀取「/fixture/Team、Notes/資料」", ["/fixture/Team、Notes"]), false);
});

test("folder read requests and memory query attribution are independent", () => {
  const roots = ["/fixture/home"];
  const explicit = workspaceFolderReadRequest("Read the SEO notes from /fixture/External/project. Find the maintainer separately.", roots)?.matchesMemoryQuery;
  assert.equal(explicit?.("SEO"), true);
  assert.equal(explicit?.("/fixture/External/project"), true);
  assert.equal(explicit?.("maintainer"), false);
  assert.equal(explicit?.("project"), false);
  assert.equal(explicit?.("SEO 作者"), false);
  assert.equal(explicit?.("SEO 版本"), false);
  assert.equal(workspaceFolderReadRequest("請讀取 /fixture/External/project 裡面的 SEO 作者。", roots)?.matchesMemoryQuery?.("SEO 作者"), true);
  assert.equal(workspaceFolderReadRequest("Leave /fixture/External/project alone. Read the old onboarding notes.", roots), undefined);
  assert.equal(workspaceFolderReadRequest("Read the SEO notes in /fixture/External/project. Never mind, ignore that folder.", roots), undefined);
  assert.equal(workspaceFolderReadRequest("請不要讀 /fixture/External/project，另外找維護者。", roots), undefined);
  assert.equal(workspaceFolderReadRequest("Read the SEO notes in /fixture/home/project.", roots), undefined);
  assert.equal(workspaceFolderReadRequest("Read SEO in /fixture/External/project. Actually, only use Workspace memory instead.", roots), undefined);
  assert.equal(workspaceFolderReadRequest("Read SEO in /fixture/External/project. Instead, use Workspace memory.", roots), undefined);
  assert.equal(workspaceFolderReadRequest("請讀取 /fixture/External/project 裡面的 SEO 資料。改用工作區記憶就好。", roots), undefined);
  assert.equal(workspaceFolderReadRequest("請讀取 /fixture/External/project 裡面的 SEO 資料。其實，改用工作區記憶就好。", roots), undefined);
  for (const message of [
    "Read SEO in /fixture/External/project. Skip shared memory but search Workspace memory for SEO.",
    "Read SEO in /fixture/External/project and then consult Workspace memory for SEO.",
    "Read SEO in /fixture/External/project. Use Workspace memory instead of private notes.",
    "Read SEO in /fixture/External/project. Separately, use Workspace memory instead.",
    "Read SEO and ASO in /fixture/External/project. Use Workspace memory for both topics instead of private notes.",
    "Read SEO and ASO in /fixture/External/project. Use only Workspace memory for the ASO revision.",
    "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。另外用工作區記憶查這兩項。",
    "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。還是請讀取原資料夾裡的工作區記憶匯出檔。",
  ]) {
    const request = workspaceFolderReadRequest(message, roots);
    assert.ok(request);
    assert.equal(request.matchesMemoryQuery, undefined);
  }
});

for (const [language, message, permission, label] of [
  ["en", "Read the SEO and ASO notes in /fixture/External/project and summarize them.", /don’t have permission/, "English"],
  ["zh-Hans", "请阅读 /fixture/External/project 里面的 SEO 和 ASO 资料。", /没有这个文件夹的读取权限/, "Simplified Chinese"],
  ["zh-Hant", "/fixture/External/project 這個是工作的目錄，裡面有關於SEO的和ASO的記憶，你對齊一下。", /沒有這個資料夾的讀取權限/, "Traditional Chinese"],
  ["zh-Hant", "手冊：https://example.invalid/guide。請讀取：/fixture/External/project 裡面的 SEO 和 ASO 資料。", /沒有這個資料夾的讀取權限/, "a folder request after a URI"],
  ["zh-Hant", "不用查工作區記憶。請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。", /沒有這個資料夾的讀取權限/, "an explicitly excluded memory source"],
  ["en", "You don't need to search Workspace memory. Read SEO and ASO in /fixture/External/project.", /don’t have permission/, "an exclusion with a subject"],
  ["zh-Hant", "這次不用查工作區記憶。請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。", /沒有這個資料夾的讀取權限/, "an exclusion with a time qualifier"],
  ["en", "Do not search either Workspace memory or shared notes. Read SEO and ASO in /fixture/External/project.", /don’t have permission/, "an exclusion covering two coordinated sources"],
  ["en", "Read SEO and ASO in the Workspace memory export at /fixture/External/project.", /don’t have permission/, "a memory export stored in the folder"],
]) {
  test("empty memory searches report the folder access limit through the Host for " + label, async () => {
    const notice = coreText("core.workspace.folder_read_unavailable", language);
    assert.match(notice, permission);
    const { calls, factory } = scripted({ [message]: [
      call("workspace_memory_search", { query: "SEO" }),
      call("workspace_memory_search", { query: "ASO" }),
      reply(notice),
    ] });
    const fixture = await setup(1, factory, "controlled");
    const agent = fixture.members[0];
    try {
      await send(fixture, agent, message);
      const view = fixture.host.snapshot(fixture.id, agent).conversation;
      assert.equal(calls.length, 3);
      assert.ok(JSON.stringify(calls[0].history).includes(notice), "the first model round receives the access limit in turn context");
      assert.equal(view.pendingQuestion, null);
      const results = view.history.filter(row => row.role === "tool").flatMap(row => row.results)
        .filter(result => result.name === "workspace_memory_search");
      assert.equal(results.length, 2);
      for (const result of results) {
        assert.ok(!result.isError);
        const payload = JSON.parse(result.content.split("\n\n<system-reminder>")[0]);
        assert.deepEqual(payload.hits, []);
        assert.equal(payload.folderAccessNotice, notice);
      }
      assert.ok(view.history.some(row => row.role === "assistant" && row.text === notice));
    } finally { await fixture.host.close(); }
  });
}

test("an out-of-scope folder request can explain the access limit without a memory search", async () => {
  const message = "Read the notes in /fixture/External/project.";
  const notice = coreText("core.workspace.folder_read_unavailable", "en");
  const { calls, factory } = scripted({ [message]: [reply(notice)] });
  const fixture = await setup(1, factory, "controlled");
  const agent = fixture.members[0];
  try {
    await send(fixture, agent, message);
    const view = fixture.host.snapshot(fixture.id, agent).conversation;
    assert.equal(calls.length, 1);
    assert.ok(JSON.stringify(calls[0].history).includes(notice));
    assert.equal(view.pendingQuestion, null);
    assert.ok(view.history.some(row => row.role === "assistant" && row.text === notice));
  } finally { await fixture.host.close(); }
});

for (const [label, message, queries, origin, firstRoundNotice] of [
  ["an incidental path", "Leave /fixture/External/project alone. Find the maintainer and revision of the onboarding notes.",
    ["maintainer", "revision"]],
  ["an independent lookup in a folder request", "Read the SEO and ASO notes in /fixture/External/project, and find the reviewer and maintainer separately.",
    ["reviewer", "maintainer"]],
  ["independent queries that share keywords", "Read the SEO and ASO notes in /fixture/External/project. Separately find the SEO handbook maintainer and ASO handbook revision in Workspace memory.",
    ["SEO handbook maintainer", "ASO handbook revision"]],
  ["an explicit withdrawal after the folder request", "Read the SEO and ASO notes in /fixture/External/project. Actually, do not read that folder. Find SEO and ASO in Workspace memory.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["an independent memory lookup for Chinese short words", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。另查工作區記憶裡的 SEO 作者與 ASO 版本。",
    ["SEO 作者", "ASO 版本"], undefined, { locale: "zh-Hant", present: true }],
  ["two explicitly different sources for identical topics", "Read the SEO and ASO notes in /fixture/External/project. Separately search Workspace memory for SEO and ASO.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["a switch to Workspace memory instead of the folder", "Read the SEO and ASO notes in /fixture/External/project. Actually, only use Workspace memory instead.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["a Traditional Chinese switch to Workspace memory", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: false }],
  ["an English switch of both topics to Workspace memory", "Read the SEO and ASO notes in /fixture/External/project. Actually, use only Workspace memory for both topics instead.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["a Traditional Chinese switch of both topics to Workspace memory", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶查這兩項就好。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: false }],
  ["an outstanding folder read after an English memory switch", "Read SEO and ASO and the rollout checklist from /fixture/External/project. SEO and ASO are the urgent pair. Use only Workspace memory for both topics instead. I still need the rollout checklist from the folder.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["an outstanding folder read after a Traditional Chinese memory switch", "請讀取 /fixture/External/project 裡面的 SEO、ASO 和上線清單。SEO 和 ASO 是要先查的兩項。改用工作區記憶查這兩項就好。上線清單還是請讀原資料夾。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: true }],
  ["a final English memory-only instruction after a folder follow-up", "Read SEO and the rollout checklist from /fixture/External/project. I still need the checklist from the folder. Actually, only use Workspace memory instead.",
    ["SEO", "checklist"], undefined, { locale: "en", present: false }],
  ["English memory notes about the original folder", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Search Workspace memory for notes about the original folder.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["Traditional Chinese memory notes about the original folder", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。請查看工作區記憶中原資料夾的 SEO 筆記。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: false }],
  ["a renewed folder source alongside a memory search", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Search Workspace memory for SEO and still read the original folder for ASO.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["a renewed English folder source after a comma", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Search Workspace memory for SEO, then read the original folder for ASO.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["a renewed Traditional Chinese folder source after a comma", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。請查工作區記憶裡的 SEO，並讀取原資料夾裡的 ASO。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: true }],
  ["a memory read where the folder topic is mentioned before the memory source", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Read the original folder’s SEO summary from Workspace memory.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["a folder read for a memory-related purpose", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Still read the compatibility checklist from the original folder to verify which notes are stored in Workspace memory.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["a quoted note title resembling a new instruction", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Search Workspace memory for the note titled “Prepare SEO, then read the original folder for ASO”.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["a quoted English memory source after the topic", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Read the original folder’s SEO summary from “Workspace memory”.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["a quoted Traditional Chinese memory source before the topic", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。請從「工作區記憶」讀取原資料夾的 SEO 摘要。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: false }],
  ["a Markdown-formatted memory source after the topic", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Read the original folder’s SEO summary from **Workspace memory**.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["a quoted English memory label used as a folder note title", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Still read the note titled “Workspace memory” from the original folder.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["a quoted Traditional Chinese memory label used as a folder note title", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。還是請讀取名為「工作區記憶」的筆記，內容從原資料夾取得。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: true }],
  ["an explicit English memory source with within", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Within Workspace memory, read the original folder’s SEO summary.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["an explicit Traditional Chinese memory source with a source complement", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。請以工作區記憶為來源，查看原資料夾的 SEO 摘要。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: false }],
  ["an English report derived from memory and read from the folder", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. I still need the report from the original folder, the one based on Workspace memory.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["a Traditional Chinese summary derived from memory and read from the folder", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。請讀取原資料夾裡那份根據工作區記憶寫成的摘要。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: true }],
  ["a description of memory as preparation material", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。請讀取原資料夾裡那份以工作區記憶為準備素材的摘要。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: true }],
  ["English memory framed as the sole source of the current read", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Based on Workspace memory alone, review the original folder’s SEO summary.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["Traditional Chinese memory framed as the sole source of the current read", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。這次只根據工作區記憶，請查看原資料夾的 SEO 摘要。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: false }],
  ["a complete Traditional Chinese source complement before a colon", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。請以工作區記憶為準：查看原資料夾的 SEO 摘要。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: false }],
  ["an English memory index followed by an explicit physical read", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Based on Workspace memory’s index, read the report from the original folder.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["a Traditional Chinese memory index followed by an explicit physical read", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。請根據工作區記憶的索引，從原資料夾讀取 SEO 摘要。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: true }],
  ["an English folder location statement followed by an attachment read", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. The old report is in the original folder, please read the summary attached to this message.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["a Traditional Chinese folder location statement followed by an attachment read", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。那份報告在原資料夾，請讀取這則訊息附上的摘要。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: false }],
  ["a fronted English folder source with then", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Then from the original folder, read the rollout checklist.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["a fronted Traditional Chinese folder source with 還是", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。還是從原資料夾讀取上線清單。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: true }],
  ["an English location update with an explicit message attachment", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Still in the original folder, please read the summary attached to this message instead.",
    ["SEO", "ASO"], undefined, { locale: "en", present: false }],
  ["a Traditional Chinese location update with an explicit message attachment", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。仍在原資料夾，請讀取這則訊息附上的摘要。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: false }],
  ["an English folder read followed by comparison to an attachment", "Read SEO and ASO in /fixture/External/project. Actually, only use Workspace memory instead. Then from the original folder, read the rollout checklist and compare it with the summary attached to this message.",
    ["SEO", "ASO"], undefined, { locale: "en", present: true }],
  ["a Traditional Chinese folder read followed by comparison to an attachment", "請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。改用工作區記憶就好。還是從原資料夾讀取上線清單，並與這則訊息附上的摘要比對。",
    ["SEO", "ASO"], undefined, { locale: "zh-Hant", present: true }],
  ["a separate source in the same sentence", "Read the SEO and ASO notes in /fixture/External/project and independently search Workspace memory for SEO and ASO.",
    ["SEO", "ASO"]],
  ["a URI with CJK punctuation in its pathname", "At https://example.invalid/版本。/fixture/External/project please summarize SEO and ASO.",
    ["SEO", "ASO"]],
  ["a second source with the existing and-then boundary", "Read the SEO and ASO notes in /fixture/External/project and then consult Workspace memory for SEO and ASO.",
    ["SEO", "ASO"]],
  ["a positive memory request after an excluded one", "Read the SEO and ASO notes in /fixture/External/project. Skip shared memory but search Workspace memory for SEO and ASO.",
    ["SEO", "ASO"]],
  ["a request to remember to search", "This time don't forget to search Workspace memory. Read SEO and ASO in /fixture/External/project.",
    ["SEO", "ASO"]],
  ["a request not to miss a source", "這次不要漏查工作區記憶。請讀取 /fixture/External/project 裡面的 SEO 和 ASO 資料。",
    ["SEO", "ASO"]],
  ["a request not to ignore two sources", "Do not ignore Workspace memory or shared notes. Read SEO and ASO in /fixture/External/project.",
    ["SEO", "ASO"]],
  ["a later instruction to ignore the named folder", "Read the SEO and ASO notes in /fixture/External/project. Never mind, ignore that folder. Search Workspace memory for SEO and ASO.",
    ["SEO", "ASO"]],
  ["an internal scheduled turn", "Read the SEO and ASO in /fixture/External/project.", ["SEO", "ASO"],
    { source: "host", channel: "internal", clientId: "schedule:fixture" }, { locale: "en", present: false }],
]) {
  test(label + " keeps folder access separate from ordinary zero-hit memory results", async () => {
    const { calls, factory } = scripted({ [message]: [
      ...queries.map(query => call("workspace_memory_search", { query, scope: "workspace" })),
      reply("No matching workspace notes."),
    ] });
    const fixture = await setup(1, factory, "controlled");
    const agent = fixture.members[0];
    try {
      await send(fixture, agent, message, origin);
      const view = fixture.host.snapshot(fixture.id, agent).conversation;
      assert.equal(calls.length, 3);
      assert.equal(view.pendingQuestion, null);
      if (firstRoundNotice) {
        const notice = coreText("core.workspace.folder_read_unavailable", firstRoundNotice.locale);
        assert.equal(JSON.stringify(calls[0].history).includes(notice), firstRoundNotice.present);
      }
      const results = view.history.filter(row => row.role === "tool").flatMap(row => row.results)
        .filter(result => result.name === "workspace_memory_search");
      assert.equal(results.length, 2);
      for (const result of results) {
        assert.ok(!result.isError);
        const payload = JSON.parse(result.content.split("\n\n<system-reminder>")[0]);
        assert.deepEqual(payload.hits, []);
        assert.equal(payload.folderAccessNotice, undefined);
      }
    } finally { await fixture.host.close(); }
  });
}
