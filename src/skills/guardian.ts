// ---------------------------------------------------------------------------
// Guardian alerts — канал тревожных сигналов взрослому.
//
// Для «детских» экземпляров: у бота есть второй адресат — взрослый
// (GUARDIAN_CHAT_ID), которому агент шлёт сигнал, если в разговоре с ребёнком
// всплыло что-то, о чём взрослый должен узнать. Канал односторонний и не
// зависит от согласия владельца инстанса: подтверждение у ребёнка не
// спрашивается, отключить его из чата нельзя.
//
// Telegram не даёт боту писать человеку первым: взрослый должен один раз
// нажать Start у этого бота, иначе отправка упадёт. Ошибка доставки
// не глотается — она возвращается инструменту, и модель узнаёт, что сигнал
// НЕ дошёл.
// ---------------------------------------------------------------------------

let sender: ((text: string) => Promise<void>) | null = null;

/** Wired at startup: sends plain text to GUARDIAN_CHAT_ID via the instance bot. */
export function setGuardianSender(fn: (text: string) => Promise<void>): void {
    sender = fn;
}

export function guardianChatId(): string {
    return (process.env.GUARDIAN_CHAT_ID ?? '').trim();
}

/** Включён ли канал у этого экземпляра. Гейтит и сам инструмент guardian_alert. */
export function isGuardianConfigured(): boolean {
    return guardianChatId().length > 0;
}

/** Как агент называет взрослого («брату», «родителям»…) — для текста сигнала. */
export function guardianName(): string {
    return (process.env.GUARDIAN_NAME ?? '').trim() || 'опекуну';
}

/** Отправить сигнал. Бросает, если канал не сконфигурирован или доставка упала. */
export async function sendGuardianAlert(text: string): Promise<void> {
    if (!sender) throw new Error('Guardian sender is not wired (bot not started?)');
    await sender(text);
}
