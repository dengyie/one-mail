import { createMimeMessage } from "mimetext";
import { getBooleanValue, normalizeAddressDomain } from "../utils";

/**
 * Check if the sender matches the source_prefix filter.
 * - empty/undefined: match all senders
 * - starts and ends with `/`: treat as regex (e.g. `/.*@example\.com$/`)
 * - otherwise: legacy startsWith match
 */
function matchSender(from: string, sourcePrefix: string | undefined): boolean {
    if (!sourcePrefix) return true;
    if (sourcePrefix.startsWith("/") && sourcePrefix.endsWith("/") && sourcePrefix.length > 2) {
        if (sourcePrefix.length > 128) return false;
        try {
            const regex = new RegExp(sourcePrefix.slice(1, -1));
            return regex.test(from.slice(0, 320));
        } catch (error) {
            console.error("Invalid regex in source_prefix:", sourcePrefix, error);
            return false;
        }
    }
    return from.startsWith(sourcePrefix);
}

const isAutoSubmittedOrBulk = (message: ForwardableEmailMessage, toAddress: string): boolean => {
    const autoSubmitted = message.headers.get("Auto-Submitted")?.trim().toLowerCase();
    if (autoSubmitted && autoSubmitted !== "no") return true;
    const precedence = message.headers.get("Precedence")?.trim().toLowerCase();
    if (precedence && ["bulk", "list", "junk", "auto_reply"].includes(precedence)) return true;
    const fromLower = (message.from || "").trim().toLowerCase();
    if (!fromLower || fromLower === "<>" || fromLower.startsWith("mailer-daemon@") || fromLower.startsWith("postmaster@")) {
        return true;
    }
    return fromLower === toAddress.trim().toLowerCase();
};

export const auto_reply = async (
    message: ForwardableEmailMessage,
    env: Bindings,
    toAddress: string = normalizeAddressDomain(message.to)
): Promise<void> => {
    const message_id = message.headers.get("Message-ID");
    // auto reply email (enforce RFC 3834 loop suppression)
    if (getBooleanValue(env.ENABLE_AUTO_REPLY) && message_id && !isAutoSubmittedOrBulk(message, toAddress)) {
        try {
            const results = await env.DB.prepare(
                `SELECT * FROM auto_reply_mails where address = ? and enabled = 1`
            ).bind(toAddress).first<Record<string, string>>();
            if (results && matchSender(message.from, results.source_prefix)) {
                if (!results.subject || !results.message) {
                    console.log("auto-reply using defaults:", !results.subject ? "subject" : "", !results.message ? "message" : "");
                }
                const msg = createMimeMessage();
                msg.setHeader("In-Reply-To", message_id);
                msg.setHeader("Auto-Submitted", "auto-replied");
                msg.setSender({
                    name: results.name || results.address,
                    addr: results.address
                });
                msg.setRecipient(message.from);
                msg.setSubject(results.subject || "Auto-reply");
                msg.addMessage({
                    contentType: 'text/plain',
                    data: results.message || "This is an auto-reply message, please reconact later."
                });
                if (getBooleanValue(env.E2E_TEST_MODE)) {
                    await message.reply({
                        from: { name: results.name || results.address, email: results.address },
                        subject: results.subject || "Auto-reply",
                        text: results.message || "This is an auto-reply message, please reconact later.",
                        headers: { "In-Reply-To": message_id },
                    });
                } else {
                    const { EmailMessage } = await import('cloudflare:email');
                    const replyMessage = new EmailMessage(
                        toAddress,
                        message.from,
                        msg.asRaw()
                    );
                    await message.reply(replyMessage);
                }
            }
        } catch (error) {
            console.log("reply email error", error);
        }
    }
}
