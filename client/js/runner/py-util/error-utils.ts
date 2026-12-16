import { pyBaseException } from "@Sk";

export interface BindingError {
    traceback: pyBaseException["traceback"];
    message: string;
    formName: string;
    binding: {
        component_name: string;
        property: string;
        code: string;
    };
}

// This metadata crosses the runner and designer message boundary.
export interface AnvilErrorInfo {
    type: string;
    message?: string;
    trace?: [string, string][];
    docId?: string;
    docUrl?: string;
    docLinkTitle?: string;
    bindingErrors?: BindingError[];
}

type AnvilBaseException = pyBaseException & {
    _anvil?: { errorObj?: AnvilErrorInfo };
};

export function getAnvilErrorInfo(error: unknown): AnvilErrorInfo | undefined {
    return error instanceof pyBaseException ? (error as AnvilBaseException)._anvil?.errorObj : undefined;
}

export function withAnvilErrorInfo<T extends pyBaseException>(error: T, errorInfo: Partial<AnvilErrorInfo>): T {
    const anvil = ((error as AnvilBaseException)._anvil ??= {});
    anvil.errorObj = { type: error.tp$name, ...errorInfo };
    return error;
}

export const strError = (err: any) =>
    typeof err === "string" ? err : err instanceof Sk.builtin.BaseException ? err.toString() : "<Internal error>";

export function reportError(err: pyBaseException | any) {
    // @ts-ignore
    window.onerror(null, null, null, null, err);
}
