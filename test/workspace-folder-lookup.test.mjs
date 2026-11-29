import { test } from "node:test";
import assert from "node:assert/strict";
import { coreText } from "../dist/i18n/messages.js";
import { workspaceFolderOutsideRoots } from "../dist/workspace/folder-reference.js";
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
});

for (const [language, message, permission] of [
  ["en", "Read the notes in /fixture/External/project and summarize them.", /don’t have permission/],
  ["zh-Hans", "请阅读 /fixture/External/project 里面的资料，整理项目记录。", /没有这个文件夹的读取权限/],
  ["zh-Hant", "請讀取 /fixture/External/project 裡面的資料，彙整專案記錄。", /沒有這個資料夾的讀取權限/],
]) {
  test("empty memory searches report the folder access limit through the Host in " + language, async () => {
    const notice = coreText("core.workspace.folder_read_unavailable", language);
    assert.match(notice, permission);
    const { calls, factory } = scripted({ [message]: [
      call("workspace_memory_search", { query: "SyntheticMissOne" }),
      call("workspace_memory_search", { query: "SyntheticMissTwo" }),
      reply(notice),
    ] });
    const fixture = await setup(1, factory, "controlled");
    const agent = fixture.members[0];
    try {
      await send(fixture, agent, message);
      const view = fixture.host.snapshot(fixture.id, agent).conversation;
      assert.equal(calls.length, 3);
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
