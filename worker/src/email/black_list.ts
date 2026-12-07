import { CONSTANTS } from "../constants";

export const isBlocked = async (from: string, env: Bindings): Promise<boolean> => {
    const envBlockWords = env.BLACK_LIST
        ? env.BLACK_LIST.split(",").map(word => word.trim()).filter(Boolean)
        : [];
    if (envBlockWords.some(word => from.includes(word))) {
        return true;
    }
    if (!env.KV) {
        return false;
    }
    const rawBlockList = await env.KV.get<string[]>(CONSTANTS.EMAIL_KV_BLACK_LIST, 'json') || [];
    const blockList = rawBlockList
        .map(word => (typeof word === "string" ? word.trim() : ""))
        .filter(Boolean);
    if (blockList.some(word => from.includes(word))) {
        return true;
    }
    return false;
}
