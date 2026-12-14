/** Human-readable (Russian) text for errors thrown by the core, the API or the extension RPC. */

const BY_CODE: Record<string, string> = {
  invalid_credentials: 'Неверный e-mail или мастер-пароль',
  two_factor_required: 'Нужен код двухфакторной аутентификации',
  invalid_two_factor: 'Неверный или уже использованный код',
  rate_limited: 'Слишком много попыток. Подождите несколько минут',
  signup_closed: 'Регистрация на этом сервере закрыта',
  invalid_invite: 'Нужен действующий код приглашения',
  email_taken: 'Этот e-mail уже зарегистрирован',
  conflict: 'Запись изменили на другом устройстве. Данные обновлены — повторите правку',
  quota_exceeded: 'Хранилище переполнено',
  peer_unreachable:
    'Другой сервер кластера недоступен. Записи на нём пропали бы при смене ключа: повторите, когда он вернётся',
  unauthorized: 'Сессия завершена. Войдите снова',
  not_found: 'Запись не найдена',
  payload_too_large: 'Слишком большой объём данных',
  internal: 'Ошибка сервера',
};

const BY_NAME: Record<string, string> = {
  WrongPasswordError: 'Неверный мастер-пароль',
  NetworkError: 'Сервер недоступен. Проверьте адрес и подключение',
  ConflictError: BY_CODE.conflict as string,
  VaultLockedError: 'Хранилище заблокировано',
  WeakKdfError: 'Сервер прислал небезопасные параметры KDF — вход отменён',
  ExportPasswordError: 'Неверный пароль файла экспорта',
  CsvImportError: '',
  TotpParseError: 'Это не похоже на секрет 2FA (otpauth:// или base32)',
  SshKeygenUnsupportedError:
    'Этот браузер не умеет создавать ключи Ed25519. Обновите его или вставьте готовый ключ',
};

export function errorCode(e: unknown): string | undefined {
  return typeof e === 'object' && e !== null && 'code' in e
    ? String((e as { code: unknown }).code)
    : undefined;
}

export function describeError(e: unknown): string {
  if (!(e instanceof Error) && !(typeof e === 'object' && e !== null && 'message' in e)) return String(e);
  const err = e as Error & { code?: string };
  const code = errorCode(err);
  if (code && BY_CODE[code]) return BY_CODE[code];
  const byName = BY_NAME[err.name];
  if (byName) return byName;
  return err.message || 'Неизвестная ошибка';
}
