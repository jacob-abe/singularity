CREATE TABLE project (
  id TEXT PRIMARY KEY,
  worktree TEXT NOT NULL,
  vcs TEXT,
  name TEXT
);

CREATE TABLE workspace (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  branch TEXT,
  directory TEXT,
  extra TEXT,
  project_id TEXT NOT NULL,
  time_used INTEGER NOT NULL
);

CREATE TABLE session (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  workspace_id TEXT,
  parent_id TEXT,
  slug TEXT NOT NULL,
  directory TEXT NOT NULL,
  path TEXT,
  title TEXT NOT NULL,
  version TEXT NOT NULL,
  model TEXT,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  time_archived INTEGER
);

CREATE TABLE message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data TEXT NOT NULL
);

CREATE TABLE part (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data TEXT NOT NULL
);

INSERT INTO project (id, worktree, vcs, name) VALUES
  ('project-root', '/native/opencode/project-root', 'git', 'Root project'),
  ('project-child', '/native/opencode/child-project', 'git', 'Child project');

INSERT INTO workspace (id, type, name, branch, directory, extra, project_id, time_used) VALUES
  ('workspace-root', 'local', 'Root workspace', 'native/feature', '/native/opencode/workspace', '{"head":"native-head-123"}', 'project-root', 5000);

INSERT INTO session (
  id, project_id, workspace_id, parent_id, slug, directory, path, title,
  version, model, time_created, time_updated, time_archived
) VALUES
  ('ses_root_native', 'project-root', 'workspace-root', NULL, 'root', '__ROOT_CWD__', 'native/root/path', 'Root TOKEN=title-secret', '1.17.18', NULL, 1000, 5000, NULL),
  ('ses_child_native', 'project-child', NULL, 'ses_root_native', 'child', '/native/child/cwd', 'native/child/path', 'Explicit child', '1.17.18', NULL, 1500, 3500, NULL);

INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES
  ('msg_01_user', 'ses_root_native', 1000, 1001, '{"role":"user","time":{"created":1000}}'),
  ('msg_02_assistant', 'ses_root_native', 1000, 2000, '{"role":"assistant","modelID":"fixture-model","time":{"created":1100,"completed":2000},"path":{"cwd":"__ROOT_CWD__","root":"/native/opencode/message-root"}}'),
  ('msg_03_user', 'ses_root_native', 3000, 3001, '{"role":"user","time":{"created":3000}}'),
  ('msg_child_user', 'ses_child_native', 1600, 1601, '{"role":"user","time":{"created":1600}}');

INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES
  ('part_01', 'msg_01_user', 'ses_root_native', 1000, 1000, '{"type":"text","text":"Plan TOKEN=message-secret safely"}'),
  ('part_02', 'msg_02_assistant', 'ses_root_native', 1100, 1100, '{"type":"reasoning","text":"PRIVATE_REASONING_MUST_NOT_ESCAPE"}'),
  ('part_03', 'msg_02_assistant', 'ses_root_native', 1200, 1200, '{"type":"text","text":"Observable answer with Bearer abcdefghijklmnop"}'),
  ('part_04', 'msg_02_assistant', 'ses_root_native', 1300, 1300, '{"type":"tool","callID":"call-bash","tool":"bash","state":{"status":"completed","input":{"command":"API_TOKEN=command-secret git status --token flag-secret"},"output":"RAW_TOOL_OUTPUT_SECRET","metadata":{"exit":0,"output":"NESTED_RAW_OUTPUT_SECRET"},"time":{"start":1200,"end":1300}}}'),
  ('part_05', 'msg_02_assistant', 'ses_root_native', 1400, 1400, '{"type":"tool","callID":"call-edit","tool":"edit","state":{"status":"completed","input":{"filePath":"/repo/src/index.ts","oldString":"PRIVATE_OLD_FILE_CONTENT","newString":"PRIVATE_NEW_FILE_CONTENT"},"output":"PRIVATE_DIFF_OUTPUT","metadata":{"diff":"PRIVATE_DIFF"},"time":{"start":1300,"end":1400}}}'),
  ('part_06', 'msg_02_assistant', 'ses_root_native', 1500, 1500, '{"type":"tool","callID":"call-read","tool":"read","state":{"status":"completed","input":{"filePath":"/repo/README.md"},"output":"PRIVATE_FILE_CONTENT","metadata":{"preview":"PRIVATE_PREVIEW"},"time":{"start":1400,"end":1500}}}'),
  ('part_07', 'msg_03_user', 'ses_root_native', 3000, 3000, '{"type":"text","text":"Verify after coding"}'),
  ('part_child', 'msg_child_user', 'ses_child_native', 1600, 1600, '{"type":"text","text":"Child request"}');
