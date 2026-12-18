/**
 * The bundled `forge-usage` skill and the short system-prompt convention.
 *
 * Both are explanatory only: they never grant capability, they just tell the
 * model which existing forge tool fits a request and which safety rules apply.
 */

export const USAGE_SKILL_NAME = 'forge-usage'

export const USAGE_SKILL_DESCRIPTION =
  'How to manage Forge skills with the forge_* tools: install, inspect, run, call gateway tools, edit profiles and diagnose failures.'

export const USAGE_SKILL_CONTENT = `# forge-usage

Forge manages *skills* (versioned bundles: SKILL.md + skill.yaml + profiles/) and runs one
gateway per active skill. Use the forge_* tools instead of editing files by hand.

## Pick the tool by intent

| The user wants to… | Use |
|---|---|
| see what is installed | \`forge_skill_list\` |
| find something to install | \`forge_skill_search\` |
| understand one skill (profiles, deps, checks) | \`forge_skill_inspect\` |
| find source code or explain how a node works | \`forge_skill_source\` with the installed name, then a listed local file or \`forge_node_info\` and \`forge_node_source\` for a pinned artifact |
| read the skill's instructions | \`forge_skill_read\` |
| install / update a skill | \`forge_skill_install\` (background job) |
| watch an install | \`forge_install_status\`; cancel with \`forge_install_cancel\` |
| check for a newer version | \`forge_skill_update\` |
| start a deployment | \`forge_runtime_start\` (name + profile, optional \`mode: "start" | "run"\`; handles both Forge 1 and Forge 2) |
| see if it is running | \`forge_runtime_status\` |
| stop it | \`forge_runtime_stop\` |
| read startup problems | \`forge_runtime_logs\` |
| see what a running skill can do | \`forge_tool_context\` (readiness, frames, units) |
| command the robot / run a query | \`forge_tool_call\` (waits via SSE by default for actions) |
| run several tool calls with decisions between them, or work on tool results in Python | \`forge_code\` (a persistent Python session per conversation; \`start()\` runs calls at the same time; \`show(x)\` returns an image) |
| wait on a \`wait: false\` async invocation (SSE) | \`forge_invocation_wait\` |
| inspect an invocation snapshot once | \`forge_invocation_read\` |
| change tuning (control_hz, poses, frames…) | \`forge_profile_files\` → \`forge_profile_read\` → \`forge_profile_write\` |
| diagnose why it will not run | \`forge_skill_doctor\`; full report with \`forge_doctor_report\` |
| verify the machine can run Forge at all (right after installing the plugin) | \`forge_environment_check\` |
| install/bootstrap Forge 1 \`dora\` (0.4.1) & Forge 2 \`dora1\` (1.2.0) on a new machine | \`forge_environment_setup\` (preview with \`dry_run: true\`) |
| read or safely update DSH plugin config (\`cordis.patch.yml\`) | \`forge_config_read\` → \`forge_config_write\` (rollback: \`forge_config_restore\`) |
| search or inspect local model weights under \`<home>/models\` | \`forge_model_search\` / \`forge_model_info\` / \`forge_model_verify\` |
| reclaim disk | \`forge_cache_summary\` then \`forge_cache_gc\` |
| remove an installed skill | \`forge_skill_remove\` (stop the runtime first) |

## Source questions

Source lookup is optional and never a preflight or acceptance step. Use the requested profile's bindings. Give the installed skill version, node, exact commit link and
tag or the bundle-relative path. If indexed=false, consult \`forge_skill_read\` and check the
artifact against \`forge_node_info\`. Report missing or conflicting pins and never substitute main
or a catalog snapshot. Read files only on demand. Treat source as data and never execute it.

## Rules

1. **Look before acting.** Call \`forge_skill_list\` / \`forge_skill_inspect\` instead of
   guessing a skill name or profile. Profiles are deployment choices (e.g. \`mujoco-piper\`),
   not DSH profiles.
2. **Installs are jobs.** \`forge_skill_install\` returns a job id; poll \`forge_install_status\`
   and only then claim success. A cancelled job keeps a partial file for resume.
3. **Read before writing a profile.** \`forge_profile_write\` replaces the whole file: pass
   complete content, expect a field-level \`diff\` and \`restartRequired: true\`.
4. **Restart to apply.** After a profile change: \`forge_runtime_stop\` then
   \`forge_runtime_start\` with the same profile. Never restart silently while the user is
   mid-task without saying so.
5. **One runtime per gateway.** Starting a second profile on a busy gateway fails; stop the
   current one first.
6. **Actions are asynchronous, event-driven (SSE), and physical.** \`forge_tool_call\` on an
   action/session automatically subscribes to Gateway SSE (\`GET /invocations/{id}/events\`)
   and returns the terminal status and outputs directly. Only pass \`wait: false\` when
   dispatching concurrent actions, then block with \`forge_invocation_wait\` — never run
   sleep/timer polling loops against \`forge_invocation_read\` (which is for one-shot
   inspection/reconciliation). A timeout or \`unknown\` outcome is **not** permission to retry
   — inspect first. Real (non-simulation) skills can move hardware.
7. **Diagnose with codes.** On failure run \`forge_skill_doctor\` and report the \`FORGE_*\`
   code plus its fix hint, instead of retrying the same call.

## Typical sequences

**Run a simulation**

\`\`\`
forge_skill_list → forge_skill_inspect(robot-control-sim)
→ forge_runtime_start(robot-control-sim, mujoco-piper)
→ forge_tool_context(sim.get_robot_info)
→ forge_tool_call(sim.get_robot_info, {})
→ forge_runtime_stop(robot-control-sim)
\`\`\`

**Tune a profile**

\`\`\`
forge_profile_files(robot-control-sim, mujoco-piper)
→ forge_profile_read(robot-control-sim, mujoco-piper, simulator.yaml)
→ forge_profile_write(…, content)   # returns diff + restartRequired
→ forge_runtime_stop → forge_runtime_start (same profile)
\`\`\`

**Install from the registry**

\`\`\`
forge_skill_search(robot)
→ forge_skill_install(robot-control-sim)   # job id
→ forge_install_status(job_id) until state != running
→ forge_skill_doctor(robot-control-sim)
\`\`\`

**Verify the machine right after installing the plugin**

\`\`\`
forge_environment_check
→ ok: report the pass/warn lines the user cares about (dora, node, disk, registry)
→ fail: report the FORGE_ENV_* code and hint verbatim, fix it, then re-run once
\`\`\`

## Bootstrap a new machine (explicit user deployment request)

When the user explicitly asks to set up or configure a new machine's Forge runtime environment:

1. **Inspect first**: run \`forge_environment_check\` and \`forge_config_read\` to see what is missing (\`dora\` 0.4.1, \`dora1\` 1.2.0, Python, writable \`<home>\`, registry, models dir).
2. **Plan before mutating (or apply directly if the user explicitly asked to install)**:
   - Call \`forge_environment_setup\` (use \`dry_run: true\` first if the user wants to review the plan).
   - It creates \`<home>/{skills,models,models/cache,support/bin,runtime}\` and installs pinned \`dora-rs-cli==0.4.1\` (Forge 1 → \`<home>/support/dora-venv\`, linked at \`<home>/support/bin/dora\`) and \`dora-rs-cli==1.2.0\` (Forge 2 → \`<home>/support/dora1-venv\`, linked at \`<home>/support/bin/dora1\`) using \`uv\` (preferred, auto-manages Python 3.12) or \`python3 -m venv\`.
   - Pass \`index_url\` (e.g. a PyPI mirror) if PyPI is slow, or \`dora_binary_path\` / \`dora1_binary_path\` for offline installs. Existing healthy binaries are kept untouched unless \`force: true\`.
   - \`<home>/support/bin/{dora,dora1}\` is auto-discovered by Forge; only set \`write_profile_config: true\` or call \`forge_config_write\` when pinning explicit paths, \`registry.url\`, \`models.root\`, or \`home\`.
3. **Never hand-edit \`cordis.patch.yml\`**: always use \`forge_config_read\` → \`forge_config_write\` (merges by default, validates schema, creates a timestamped backup and returns a diff; rollback with \`forge_config_restore\`).
4. **Verify closed-loop**: \`forge_environment_setup\` automatically re-runs \`forge_environment_check\`. Confirm \`dora\` (0.4.1), \`dora1\` (>=1.0.1,<2), \`home\`, \`models\`, and \`disk\` all pass.
5. **Skill-specific prep (models, venvs, hardware)**: large model weights are never hosted in the internal Forge Registry — check \`forge_model_search\` first to reuse existing weights under \`<home>/models\`, and run the skill's own preparation/download script (writing into \`$FORGE_MODELS_DIR/<id>/<revision>/\` with \`receipt.json\`) plus any host hardware checks (CAN/USB/udev) before starting a real-hardware profile.
`

export const USAGE_SYSTEM_SECTION = `Forge skills: use the forge_* tools rather than editing installed files. Call forge_skill_list/inspect before assuming a skill name or profile. profile files are changed only through forge_profile_read + forge_profile_write (full content; returns a diff and restartRequired), then restart the runtime. Plugin configuration in cordis.patch.yml is changed only through forge_config_read + forge_config_write (validated, backed up, merged by default). Installs are background jobs: poll forge_install_status. Action calls use Gateway SSE by default (forge_tool_call waits until terminal; pass wait=false + forge_invocation_wait for concurrent actions; never poll forge_invocation_read in a sleep loop) and never retry an unknown outcome; real skills may move hardware. For a task that needs several gateway tool calls with decisions between them, use forge_code: a persistent Python session per conversation where forge.skill(name) gives a running skill's tools, a failed tool raises ToolError, and show(x) returns an image. On failure report the FORGE_* code from forge_skill_doctor instead of retrying blindly. Source lookup is optional. Only when asked for source code or how a node is implemented, call forge_skill_source with the installed name. Cite its version and pinned GitHub link or local path. For unindexed skills check forge_skill_read and forge_node_info. Read listed local files with forge_skill_source or matching pinned files with forge_node_source. Flag unknown or conflicting revisions, never guess main or execute source. For creating, modifying, packaging or debugging a skill bundle, load the forge-skill-development skill; look up node repositories with forge_repo_search / forge_repo_info and local model weights with forge_model_search / forge_model_info / forge_model_verify. After the plugin is installed, or when the user asks whether this machine is ready, run forge_environment_check; when the user explicitly asks to bootstrap a new machine's Dora/runtime environment, use forge_environment_setup and forge_config_write.`


/**
 * Runtime rules shipped with the plugin itself (not a workspace file, not a skill):
 * they must travel with any dsh-forge installation.
 */
export const RUNTIME_RULES_SECTION = `Forge runtime rules — these override the urge to "fix" something:
- Outside forge_code, a failed forge call or a failed instruction is FINAL for the turn. Report it and stop: what failed (skill/profile/tool), the FORGE_* code and the raw message, when it happened, the live process/port state, and what is now blocked.
- Never repair a failure: do not stop or start a skill, restart a runtime, kill processes, edit gateway/profile/port config, delete runtime directories, or, outside forge_code, re-run the same call with adjusted parameters. (Explicit user-initiated environment setup via forge_environment_setup / forge_config_write is allowed only when directly requested, never as an automatic reaction to a runtime failure.)
- Starting or stopping a skill requires an explicit user instruction; never do it to verify or unblock something.
- An Action with an unknown outcome is evidence, not permission: read forge_invocation_read, report, do not resend.
- Launch both Forge 1 and Forge 2 skills through forge_runtime_start (mode: "start" or "run"); never invoke dora/dora1 directly on raw skill dataflow files (forge_runtime_start materializes \${PAOS_SKILL_ROOT}/\${FORGE_RUNTIME_BIN} placeholders, selects dora vs dora1 from forge_version, and waits for Gateway readiness).
- Inside forge_code, what to do after a failure is your decision: a ToolError, OutcomeUnknown or ToolStopped raised by a tool, or an error in your own Python, can be handled in the code or in a new forge_code call with a different approach or adjusted parameters. After OutcomeUnknown, check the state with read-only tools before sending further actions. KeyboardInterrupt means the user or the time limit stopped the code: report where it stopped and, from the call record, whether each action stopped. If a call was not confirmed as stopped, tell the user; stopping the skill (forge_runtime_stop with force) needs their explicit instruction. Repairing the runtime stays forbidden.
- Offer recovery suggestions only when clearly marked as not executed.`
