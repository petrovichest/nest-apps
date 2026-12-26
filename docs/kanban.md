# Project boards

Each project has a board shared by the local CodexNest, ClaudeNest, GeminiNest,
and OpenNest instances. Open **Task board** from the project's menu, a session's
actions, or the board icon in the session header. From a task's session the
board opens with that task. The applications sharing a board must run as the
same operating-system user and resolve the project to the same directory.

The navigation's Projects tab lists the projects with their menu, **+** and drag handle;
a project's name opens or folds it without closing the others, and the open projects
are remembered on each device (at first those not folded before stay open). Under an
open project are its board and its tasks: Waiting for answer and In progress first, then
the other stages in board order, with Published initially collapsed, and last **Sessions**: the
project's sessions that are not tasks on its board. Choosing a task opens its session,
in the other application when that one runs it, as the board's own link does; a task
without a session opens on the board. The Active tab still lists the active sessions.
The application opens on the board of the project shown last. Only the open projects'
boards are loaded: away from a project's board page the list asks for it every few
seconds, on that page it uses the board the page already loaded.

Stage and Sessions group choices are remembered on this device per server and project;
refreshes, mode switches and reopening a project do not change them. Every sidebar task
list starts with at most five rows, including stages, sessions, Active, pins, the archive
and nested branches. **Show more** reveals up to five additional rows; **Show less** restores
the preview. Returning to the application resets list previews without opening groups.

A session started with a project's **+** joins its board as a task in In progress and
moves on like any task. Its text is the first message; for a recorded first message the
application that runs the session reads it once recognised. The classifier names the
task and gives it a category but never splits a task that already has its session.

Column widths can be dragged and columns collapsed; Published starts collapsed. These
choices are remembered on each device. On a phone the board shows one stage at a
time. Choosing a task that has a session opens that session, in the other application
when that one runs it; its pencil opens the task's details in a side panel. A task
without a session opens its details directly.

Create a card with **+**: type its description, attach up to ten images (choose,
paste or drop them) and send it. Pressing the microphone and stopping the
recording sends the task at once with the typed text and images; the application
that received the recording transcribes it in the background, so the app can be
closed. The header microphone records a task without opening the dialog. A failed
transcription can be retried from the card. Rework comments in the task panel work
the same way. Until an agent takes a task, **Add more** in its panel appends text,
images and a recording to it in the same way (up to ten images per task); after that,
additions go to the task's session as rework. An agent assigns a category without asking questions. Questions about the work itself
appear in the execution session. There is no permanent board chat.

In CodexNest, classification runs in a temporary helper session that never appears
in the session list. If classification fails, use **Retry classification** in the
card to start a new attempt. Across all apps, an attempt that does not report within
two minutes of starting is stopped automatically and marked as failed; queued time
while the provider is unavailable does not count. Settings → New tasks can turn classification off for
tasks created in that application (their title is then the start of the task text,
without a category) and choose its model.

When a new task holds several independent tasks of different categories, the
classifier splits it: the card keeps the first task and the others appear right
below it in To do. Each part gets the original sentences that belong to it, word for
word, its own images (an image the classifier does not assign goes to every part)
and the worker assigned to the original card. A task whose text changed while it was being
classified is never split.

The initial stages are **To do → In progress → Waiting for answer → Ready →
Published**. Additional stages have a name and an optional description; they can be
renamed, moved and deleted (their tasks return to To do). Standard stages can be
renamed but keep their order. Boards created before this layout turn their Review
stage into Waiting for answer, and its tasks into Ready.

The application moves cards between In progress, Waiting for answer and Ready; the
agent never does. Dragging a card performs the step it represents: into In progress
it starts the agent, or sends a rework comment when the task already has a session;
from Ready into Published it publishes the task. A card waiting for an answer can be
moved to Ready by hand. Cards move freely to To do and custom stages, and reorder
within a stage; new and moved cards go to the top. A card stays put while its agent
works.

Idle tasks can be moved to the archive; published tasks move there automatically
after seven days. Once all tasks of a session are in the archive, the application that
runs the session moves it to the session archive too, once: a session brought back by hand
stays, and restoring a task does not bring its session back. Restoring brings a task
back. Deleting an archived task removes its pictures and archives its sessions in the
current application.

## Execution

Starting a card creates a session of the current application in the project folder.
The assignee is either a worker or a standard session with that application's defaults.
The worker receives its profile, the project-scoped and common notes available to it,
and its settings for the current application. The agent follows the project's own
rules as in any session. Tasks share the project folder, so the operator decides
which tasks may run at the same time.

Tick tasks in To do and press **Start together (N)**, or drag a selected task into
In progress. The board creates one session for each assigned worker, and one
standard session for the unassigned cards. Sessions run independently. Tasks
that share a session get one first message with a heading per task and all their
pictures. The task panel lists the other tasks in the same session.

Open **Workers** from the sidebar to browse each project's workers. Open the
Architect in a direct chat and select a project to inspect the repository and
existing workers, agree on new profiles or updates with the user, and apply them
directly after confirmation in chat. When the Architect is consulted indirectly
by another worker (for example via `worker_ask`), or when any worker proposes
changes to its own instructions, Nest returns a `/workers?proposal=...` link for
manual approval. Each application uses its own model catalogue. An unavailable saved
model is reported on the card so you can retry or change the worker's settings.

Workers open directly in their project and can be assigned to cards on that
project's board. To start work from chat, open a worker and send the task in that
conversation. A card is optional. The Architect inspects the selected project
when designing or updating a profile and uses relevant files and conventions. During the
transition, cards assigned to former shared workers switch to the standard
session for future launches and retain their existing sessions. Use the Architect
in a direct chat to grant or revoke permission to coordinate tasks (or approve
the proposal link when requested through a child session). Workers can ask a colleague a question from a project
session. A coordinator can delegate work to a colleague from a direct project
chat or a Kanban card. Direct assignments stay entirely in the worker process.
Assignments from cards create linked tasks on the board. The colleague gets a
separate session. On completion, Nest queues the result or error in the session
that made the request. It uses the worker's last reply when there is no
`worker_finish` report and signals completion if there is no reply. The result
arrives after any active turn. With `wait: false`, the result is still queued
and the requesting session can continue before it arrives. To clarify an answer
or request rework, the lead can use `worker_follow_up`
with a child session ID from `worker_results`. By default (`delivery: "queue"`),
follow-ups wait in order in that session's queue and keep its conversation
history; to send an urgent addition or correction into an active turn without
waiting for it to finish, pass `delivery: "steer"` (if the turn is no longer
running or cannot be steered, Nest safely falls back to the queue). Only the
session that started the child can send them. Each recipient uses its own profile, memory, and settings for the
application where the work started. The sidebar groups related sessions under
their team lead. Open the lead's row to go to its conversation, or use the
arrow to show the related sessions.

Workers curate their memory during normal task turns. Each new session starts
with the available notes and preferences for its worker and project. The
`memory` tool can add an entry, patch one exact span, or remove an entry. A
batch covers one target and scope and commits once the final contents fit the
2,200-character notes budget or the 1,375-character preference budget. A full
target returns its usage and current entries on a single-write attempt. The
worker can then shorten stale entries and add the new fact in one operation.
The conversation shows **Saved to memory** after a new or updated entry is
saved; click it to view the added, updated, or removed entries. CodexNest also
supplies the current memory as context for later worker
turns. Workers can read the latest entries with `memory_read` before starting
another task in an open session.
The write and consolidation behavior follows the [Hermes built-in memory tool](https://github.com/NousResearch/hermes-agent/blob/c84e8d7f81a8a12860dd802c24910c74115e36b6/website/docs/user-guide/features/memory.md).

The **Processes** tab under **Workers** shows the work across local Nest
applications, grouped by project. Open a process to see which workers it
started, their sessions and results, and the highlighted path to a pending
reply. Open the session from its details to see the conversation in the
application that owns it. Two processes can use the same worker in separate
sessions while using the same project directory.

The card follows the session:

- the session works — **In progress**;
- the agent asks through a question, an approval or a plan, or the session stops,
  fails or becomes unavailable — **Waiting for answer**, with the reason;
- a turn ends — the application's quick model (Haiku in ClaudeNest, the fastest
  subscription model in CodexNest, `gemini-3.8-flash` by default in GeminiNest,
  or the task check model chosen in Settings → New tasks) reads the agent's last
  message. A question,
  a request for a decision or a reported failure keeps the card in **Waiting for
  answer** with that question; otherwise the card goes to **Ready**;
- the operator answers in the session — back to **In progress**.

**Rework** sends a typed or dictated comment, with pictures, to the same session.
**Start again**, in the task's "…" menu, starts a new session with the original task
in the application where it was pressed; a working session of the same application
is stopped first. A session working in the other application cannot be replaced.

## Publication

An agent usually publishes its work itself. When it has not, or to wait for the checks,
**Publish** in a ready task's panel, dragging it to Published, or **Publish all** in
the Ready header sends the task's own session this message: «Опубликуй только на
GitHub: подтяни изменения с GitHub, разреши конфликты (если при этом правил код —
прогони тесты), запушь и дождись проверок GitHub Actions. Даже если по правилам
проекта публикация включает что-то ещё (деплой, обновление серверов или запущенных
приложений, релиз), сейчас ничего сверх GitHub не делай.» The agent publishes as it
would when asked in a normal session, under the repository's own rules, but only to
GitHub: where those rules also deploy or release, the board asks for none of that.
The card stays in
Ready, marked as being published. When the turn ends it moves to Published, or to
Waiting for answer if the agent asks something or reports failed checks. Several
publications run one after another, since they push the same branch from the same
folder. A task that never ran has nothing to publish and moves to Published at once.
The application itself checks neither Git nor GitHub.

## Shared storage and links

Boards, queued work and agent receipts for CodexNest, ClaudeNest, GeminiNest, and
OpenNest live in `~/.local/share/nest-apps/kanban`, outside project repositories.
Set `KANBAN_DATA_DIR` to use another shared directory; all participating
applications must use the same value. State is written atomically under
interprocess locks. Restarting an application preserves cards and queued
continuations. On upgrade from an older OpenNest installation that stored a
private board in its state directory, OpenNest performs a one-time idempotent
migration of missing boards, custom stages, categories, cards, runs, images, and
voice recordings into the shared directory without overwriting existing shared
data.

Session links use the current hostname with the default application ports
(`4310` for CodexNest, `4311` for ClaudeNest, `4312` for GeminiNest, and `4313`
for OpenNest). Reverse proxies and custom ports can override sibling application
addresses with `KANBAN_CODEX_URL`, `KANBAN_CLAUDE_URL`, `KANBAN_GEMINI_URL`, and
`KANBAN_OPEN_URL` on the participating servers.

Only task classification talks to the board, through a file-based helper limited to
reporting one card's title and category, or the parts of a split task.
