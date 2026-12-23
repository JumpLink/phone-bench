// Small DOM builders: plain elements, text through textContent, no framework.
//
// Only the page imports this module; the tests stay on the device-independent
// modules, which is why nothing here runs at module level.

export interface ElementOptions {
    readonly text?: string;
    readonly class?: string;
    readonly attrs?: Readonly<Record<string, string>>;
    readonly children?: readonly (Node | string)[];
}

/** Creates one element and sets what the options name. */
export function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    options: ElementOptions = {},
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (options.text !== undefined) node.textContent = options.text;
    if (options.class !== undefined) node.className = options.class;
    for (const [name, value] of Object.entries(options.attrs ?? {})) node.setAttribute(name, value);
    for (const child of options.children ?? []) node.append(child);
    return node;
}

/** The message of an error for a person; the WebUSB failures are DOMExceptions. */
export function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
