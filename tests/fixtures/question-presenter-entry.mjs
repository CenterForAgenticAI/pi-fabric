// Test fixture: a trusted local question presenter entry, loaded by the
// client from an absolute path. It uses only the host's TUI primitives:
// ui.custom for choice questions, ui.input (with the attempt signal) for a
// text surface, ui.notify for the notice, and on() for prompt lifecycle.
const state = (globalThis.__fabricQuestionPresenterFixture ??= { loads: 0, creates: 0, disposed: 0, promptStarts: 0 });
state.loads += 1;

export function createFabricQuestionPresenter(host) {
  state.creates += 1;
  if (host.version !== 1 || host.mode !== "tui") throw new Error("unexpected host");
  const off = host.on("ui_prompt_start", () => {
    state.promptStarts += 1;
  });
  return {
    async present(request, { signal }) {
      const { presentation } = request;
      if (presentation.notice) host.ui.notify(presentation.notice, "info");
      if (presentation.questions[0]?.question === "decline me") return undefined;
      if (presentation.questions[0]?.question === "throw me") throw new Error("presenter broke");
      if (presentation.text) {
        const question = presentation.questions[0];
        const text = await host.ui.input(question.question, presentation.text.placeholder, { signal });
        if (signal.aborted) return { status: "cancelled" };
        const trimmed = typeof text === "string" ? text.trim() : "";
        return trimmed
          ? { status: "answered", answers: [{ id: question.id, status: "answered", selected: [], customText: trimmed }] }
          : { status: "cancelled" };
      }
      return host.ui.custom(
        (_tui, _theme, _keybindings, done) => {
          const onAbort = () => done({ status: "cancelled" });
          signal.addEventListener("abort", onAbort, { once: true });
          return {
            render: () => presentation.questions.map((question) => question.question),
            invalidate() {},
            // The fixture's "keys": Esc dismisses; any other input is the
            // structured result a real component would build from key presses.
            handleInput(data) {
              done(data === "\u001b" ? { status: "dismissed" } : JSON.parse(data));
            },
            dispose() {
              signal.removeEventListener("abort", onAbort);
            },
          };
        },
        { blocked: { kind: "question", message: presentation.questions[0].question } },
      );
    },
    dispose() {
      off();
      state.disposed += 1;
    },
  };
}
