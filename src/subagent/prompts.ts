import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

type PendingPrompt = {
  inline: boolean;
  open(): Promise<void>;
  cancel(): void;
};

/** Child dialogs stay parked until the user explicitly opens them from its view. */
export class SubagentPrompts {
  private readonly queue: PendingPrompt[] = [];
  private stopped = false;

  constructor(private readonly changed: () => void) {}

  get waiting() {
    return this.queue.length > 0;
  }

  async open(setHidden?: (hidden: boolean) => void) {
    const prompt = this.queue[0];
    if (!prompt) return;
    // Pi's built-in dialogs replace the editor, so temporarily uncover it.
    if (prompt.inline) setHidden?.(true);
    try {
      await prompt.open();
    } finally {
      if (prompt.inline) setHidden?.(false);
    }
  }

  cancel() {
    this.stopped = true;
    for (const prompt of [...this.queue]) prompt.cancel();
  }

  bind(parent: ExtensionUIContext, name: string): ExtensionUIContext {
    const custom: ExtensionUIContext["custom"] = <Result>(
      factory: Parameters<ExtensionUIContext["custom"]>[0],
      options?: Parameters<ExtensionUIContext["custom"]>[1],
    ) =>
      this.enqueue<Result>(
        (finish) =>
          parent.custom<Result>(
            async (tui, theme, keybindings, done) => {
              finish(() => done(undefined as Result));
              return factory(tui, theme, keybindings, done as (value: unknown) => void);
            },
            { ...options, overlay: true },
          ),
        undefined as Result,
      );

    return new Proxy(parent, {
      get: (target, property) => {
        if (property === "custom") return custom;
        if (property === "select") {
          return ((title, choices, options) =>
            this.dialog(
              (signal) => parent.select(`[${name}] ${title}`, choices, { ...options, signal }),
              undefined,
              options?.signal,
            )) satisfies ExtensionUIContext["select"];
        }
        if (property === "confirm") {
          return ((title, message, options) =>
            this.dialog(
              (signal) => parent.confirm(`[${name}] ${title}`, message, { ...options, signal }),
              false,
              options?.signal,
            )) satisfies ExtensionUIContext["confirm"];
        }
        if (property === "input") {
          return ((title, placeholder, options) =>
            this.dialog(
              (signal) => parent.input(`[${name}] ${title}`, placeholder, { ...options, signal }),
              undefined,
              options?.signal,
            )) satisfies ExtensionUIContext["input"];
        }
        if (property === "notify") {
          return ((message, type) =>
            parent.notify(`[${name}] ${message}`, type)) satisfies ExtensionUIContext["notify"];
        }
        // A headless child must not change the parent's editor, chrome, or input listeners.
        if (property === "getEditorText") return () => "";
        if (property === "onTerminalInput") return () => () => {};
        if (
          typeof property === "string" &&
          (property.startsWith("set") ||
            property === "pasteToEditor" ||
            property === "addAutocompleteProvider")
        ) {
          return () => {};
        }
        return Reflect.get(target, property);
      },
    });
  }

  private dialog<Result>(
    show: (signal: AbortSignal) => Promise<Result>,
    cancelled: Result,
    signal?: AbortSignal,
  ) {
    return this.enqueue<Result>(
      (finish) => {
        const controller = new AbortController();
        finish(() => controller.abort());
        return show(signal ? AbortSignal.any([signal, controller.signal]) : controller.signal);
      },
      cancelled,
      signal,
      true,
    );
  }

  private enqueue<Result>(
    show: (finish: (cancel: () => void) => void) => Promise<Result>,
    cancelled: Result,
    signal?: AbortSignal,
    inline = false,
  ): Promise<Result> {
    if (this.stopped || signal?.aborted) return Promise.resolve(cancelled);
    return new Promise<Result>((resolve, reject) => {
      let close: (() => void) | undefined;
      let active = false;
      const remove = () => {
        signal?.removeEventListener("abort", onAbort);
        const index = this.queue.indexOf(prompt);
        if (index >= 0) this.queue.splice(index, 1);
        this.changed();
      };
      const prompt: PendingPrompt = {
        inline,
        open: async () => {
          if (active || this.stopped) return;
          active = true;
          try {
            resolve(
              await show((cancel) => {
                close = cancel;
                if (this.stopped) cancel();
              }),
            );
          } catch (error) {
            reject(error);
          } finally {
            remove();
          }
        },
        cancel: () => {
          close?.();
          resolve(cancelled);
          remove();
        },
      };
      this.queue.push(prompt);
      const onAbort = () => prompt.cancel();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.changed();
    });
  }
}
