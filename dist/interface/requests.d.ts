export declare function oncePerRequest<T>(dir: string, name: string, args: Record<string, unknown>, launch: () => Promise<T>): Promise<T>;
export declare function withRequestReceipt<T>(dir: string, name: string, args: Record<string, unknown>, prepareAndLaunch: (reserve: () => void) => Promise<T>): Promise<T>;
export declare function readRunOptions(raw: Record<string, unknown>): {
    inputs: any[] | undefined;
    timeoutMs: number | undefined;
    expected_revision: number | undefined;
};
