// ---------------------------------------------------------------------------
// Message context — describes forwards and replies so the agent sees what the
// user is referring to (forward origin, quoted message, attached media).
// ---------------------------------------------------------------------------

import type { Context } from 'grammy';
import type { MessageOrigin } from 'grammy/types';

const QUOTE_MAX_CHARS = 400;

function truncate(text: string, max = QUOTE_MAX_CHARS): string {
    const t = text.replace(/\s+/g, ' ').trim();
    return t.length <= max ? t : `${t.slice(0, max)}…`;
}

/** Human-readable source of a forwarded/external message. */
function originName(origin: MessageOrigin): string {
    switch (origin.type) {
        case 'user': {
            const u = origin.sender_user;
            const name = [u.first_name, u.last_name].filter(Boolean).join(' ');
            return u.username ? `${name} (@${u.username})` : name;
        }
        case 'hidden_user':
            return origin.sender_user_name;
        case 'chat': {
            const title = (origin.sender_chat as { title?: string }).title;
            return title ? `чат «${title}»` : 'чат';
        }
        case 'channel': {
            const title = (origin.chat as { title?: string }).title;
            return title ? `канал «${title}»` : 'канал';
        }
    }
}

// Structural type: both Message and ExternalReplyInfo carry these fields.
interface MediaCarrier {
    document?: { file_name?: string };
    photo?: unknown;
    voice?: unknown;
    video?: unknown;
    video_note?: unknown;
    audio?: unknown;
    sticker?: unknown;
}

function attachmentLabel(src: MediaCarrier): string | null {
    if (src.document) return `файл «${src.document.file_name ?? 'без имени'}»`;
    if (src.photo) return 'фото';
    if (src.voice) return 'голосовое сообщение';
    if (src.video) return 'видео';
    if (src.video_note) return 'видеосообщение';
    if (src.audio) return 'аудио';
    if (src.sticker) return 'стикер';
    return null;
}

/** "[Пересланное сообщение — источник: X]" for forwards, else null. */
export function describeForward(ctx: Context): string | null {
    const origin = ctx.message?.forward_origin;
    if (!origin) return null;
    return `[Пересланное сообщение — источник: ${originName(origin)}]`;
}

/** "[В ответ на …]" description of the quoted message, else null. */
export function describeReply(ctx: Context): string | null {
    const msg = ctx.message;
    if (!msg) return null;

    const quote = msg.quote?.text;
    const reply = msg.reply_to_message;
    const ext = msg.external_reply;
    if (!reply && !ext && !quote) return null;

    let subject: string;
    let carrier: MediaCarrier | null = null;
    let quoted: string | undefined = quote;

    if (reply) {
        subject = reply.from?.id === ctx.me?.id
            ? 'твоё сообщение'
            : `сообщение от ${[reply.from?.first_name, reply.from?.last_name].filter(Boolean).join(' ') || 'неизвестного отправителя'}`;
        carrier = reply;
        quoted = quote ?? reply.text ?? reply.caption;
    } else if (ext) {
        subject = `сообщение из другого чата (${originName(ext.origin)})`;
        carrier = ext;
    } else {
        subject = 'сообщение';
    }

    let s = `[В ответ на ${subject}`;
    const att = carrier ? attachmentLabel(carrier) : null;
    if (att) s += ` — ${att}`;
    if (quoted) s += `: «${truncate(quoted)}»`;
    s += ']';
    return s;
}

/**
 * Combined context prefix for an incoming message (forward origin + reply
 * quote), or null when the message references nothing.
 */
export function buildIncomingContext(ctx: Context): string | null {
    const parts = [describeForward(ctx), describeReply(ctx)].filter(Boolean);
    return parts.length > 0 ? parts.join('\n') : null;
}
