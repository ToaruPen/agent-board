import type { DialogueMessage } from "../shared/dialogue.js";
import { PERF } from "../shared/perf.js";
import { h, setText } from "./dom.js";
import { AUTHOR_LABELS, statusOf } from "./labels.js";
import { clock } from "./time.js";

// Where a thread is read from and what a new message in it is posted as.
export interface ThreadSpec {
  // Shown above the messages. Null leaves the list out while it is empty.
  empty: string | null;
  // Extra control in front of the send button, such as the project of a new thread.
  extra?: HTMLElement;
  id: string;
  payload: (body: string) => unknown;
  placeholder?: string;
  postPath: string;
  readPath: string;
  send: string;
  title: string;
}

interface ThreadView {
  button: HTMLButtonElement;
  error: HTMLParagraphElement;
  form: HTMLFormElement;
  input: HTMLTextAreaElement;
  list: HTMLOListElement;
  loadToken: number;
  messages: DialogueMessage[] | null;
  root: HTMLElement;
  spec: ThreadSpec;
}

const threads = new Map<string, ThreadView>();

export function sessionThread(sessionId: string): ThreadSpec {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/messages`;
  return {
    empty: "まだメッセージはありません。",
    id: sessionId,
    payload: (body) => ({ body }),
    postPath: path,
    readPath: path,
    send: "送信",
    title: "対話",
  };
}

function renderMessage(message: DialogueMessage): HTMLLIElement {
  const head = h(
    "p",
    { class: "msg-h" },
    h("strong", { text: AUTHOR_LABELS[message.author] }),
    h("span", { class: "mono", text: clock(message.created_at) }),
  );
  if (message.author === "pen") {
    const { label, tone, why } = statusOf(message.status, message.reason);
    head.append(h("span", { class: "chip", "data-status": tone, text: label }));
    if (why) head.append(h("span", { class: "msg-why", text: why }));
  }
  return h(
    "li",
    { class: "msg", "data-author": message.author },
    head,
    h("p", { class: "msg-b", text: message.body }),
  );
}

function renderThread(tv: ThreadView): void {
  if (tv.messages === null) {
    tv.list.replaceChildren(h("li", { class: "thread-zero", text: "読み込んでいます。" }));
    return;
  }
  if (!tv.messages.length) {
    tv.list.replaceChildren(
      ...(tv.spec.empty ? [h("li", { class: "thread-zero", text: tv.spec.empty })] : []),
    );
    return;
  }
  tv.list.replaceChildren(...tv.messages.map(renderMessage));
}

export async function loadThread(threadId: string): Promise<void> {
  const tv = threads.get(threadId);
  if (!tv) return;
  tv.loadToken += 1;
  const token = tv.loadToken;
  try {
    const response = await fetch(tv.spec.readPath);
    const data = response.ok ? ((await response.json()) as { messages: DialogueMessage[] }) : null;
    if (token !== tv.loadToken) return;
    if (!data) {
      threadLoadFailed(tv);
      return;
    }
    tv.messages = data.messages;
    renderThread(tv);
  } catch {
    if (token === tv.loadToken) threadLoadFailed(tv);
  }
}

function threadLoadFailed(tv: ThreadView): void {
  if (tv.messages === null) {
    tv.list.replaceChildren(
      h("li", { class: "thread-zero", text: "スレッドを読み込めませんでした。" }),
    );
  } else setText(tv.error, "スレッドを読み込めませんでした");
}

// One node per thread. It is moved, never rebuilt, so a draft and its focus survive updates.
export function threadView(spec: ThreadSpec): ThreadView {
  const threadId = spec.id;
  const existing = threads.get(threadId);
  if (existing) return existing;
  const list = h("ol", { class: "thread" });
  const input = h("textarea", {
    "aria-label": "メッセージ",
    placeholder: spec.placeholder,
    rows: 3,
  });
  input.maxLength = PERF.dialogueMessageMaxChars;
  const button = h("button", { class: "send", text: spec.send, type: "submit" });
  const error = h("p", { class: "composer-err", role: "status" });
  const form = h(
    "form",
    { class: "composer" },
    input,
    h("div", { class: "composer-row" }, spec.extra, button, error),
  );
  const root = h("section", { class: "blk dlg card" }, h("h3", { text: spec.title }), list, form);
  const tv: ThreadView = {
    button,
    error,
    form,
    input,
    list,
    loadToken: 0,
    messages: null,
    root,
    spec,
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const body = input.value.trim();
    if (!body || button.disabled) return;
    button.disabled = true;
    setText(error, "");
    void fetch(spec.postPath, {
      body: JSON.stringify(spec.payload(body)),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
      .then(async (response) => {
        if (response.ok) input.value = "";
        else setText(error, `送信に失敗しました（${response.status}）`);
        await loadThread(threadId);
      })
      .catch(() => {
        setText(error, "送信に失敗しました");
      })
      .finally(() => {
        button.disabled = false;
      });
  });
  threads.set(threadId, tv);
  renderThread(tv);
  return tv;
}
