import {
  CsvImportError,
  type CsvImportPreview,
  detectArxExport,
  type ExportedItem,
  exportChromeCsv,
  exportEncryptedJson,
  exportPlainJson,
  previewCsvImport,
  readArxExportEntries,
  type VaultItem,
} from '@arx/core';
import { CheckCircle2, Download, FileUp, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { usePlatform, useSnapshot, useVault } from '../context.tsx';
import { describeError } from '../errors.ts';
import { Button, ErrorAlert, Field, PasswordInput, useAction } from './primitives.tsx';

const FORMAT_NAMES: Record<CsvImportPreview['format'], string> = {
  chrome: 'Google Chrome / Edge',
  firefox: 'Firefox',
  safari: 'Safari',
  bitwarden: 'Bitwarden (CSV)',
  generic: 'CSV',
};

type Pending =
  | { kind: 'csv'; preview: CsvImportPreview; fileName: string }
  | { kind: 'arx'; items: VaultItem[]; sourceIds: string[]; fileName: string }
  | { kind: 'arx-locked'; text: string; fileName: string };

/** The items of an Arx export and, in the same order, the ids they had in the file. */
function split(entries: ExportedItem[]): { items: VaultItem[]; sourceIds: string[] } {
  return { items: entries.map((e) => e.item), sourceIds: entries.map((e) => e.id) };
}

export function ImportPanel() {
  const vault = useVault();
  const snapshot = useSnapshot();
  const fileRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [exportPassword, setExportPassword] = useState('');
  const [done, setDone] = useState<number | null>(null);

  const readFile = async (file: File) => {
    setFileError(null);
    setDone(null);
    setPending(null);
    if (file.size > 50 * 1024 * 1024) {
      setFileError('Файл слишком большой');
      return;
    }
    const text = await file.text();
    try {
      const arx = detectArxExport(text);
      if (arx === 'arx-encrypted') setPending({ kind: 'arx-locked', text, fileName: file.name });
      else if (arx === 'arx-json')
        setPending({ kind: 'arx', ...split(await readArxExportEntries(text)), fileName: file.name });
      else
        setPending({ kind: 'csv', preview: previewCsvImport(text, snapshot.entries), fileName: file.name });
    } catch (e) {
      setFileError(
        e instanceof CsvImportError ? e.message : `Не удалось прочитать файл: ${describeError(e)}`,
      );
    }
  };

  const unlockExport = useAction(async () => {
    if (pending?.kind !== 'arx-locked') return;
    setPending({
      kind: 'arx',
      ...split(await readArxExportEntries(pending.text, exportPassword)),
      fileName: pending.fileName,
    });
  });

  const items =
    pending?.kind === 'csv' ? pending.preview.items : pending?.kind === 'arx' ? pending.items : [];
  const doImport = useAction(async () => {
    const n = await vault.importItems(items, pending?.kind === 'arx' ? pending.sourceIds : undefined);
    setDone(n);
    setPending(null);
  });

  return (
    <div className="stack-lg">
      <div className="section">
        <div className="section-title">Как выгрузить пароли из Google Chrome</div>
        <div className="kv">
          <ol className="steps">
            <li>
              Откройте в Chrome адрес <span className="mono">chrome://password-manager/settings</span>
            </li>
            <li>
              В разделе «Экспорт паролей» нажмите <b>Скачать файл</b> и подтвердите паролем Windows/macOS
            </li>
            <li>Выберите полученный файл «Chrome Passwords.csv» ниже</li>
          </ol>
        </div>
      </div>

      <button
        type="button"
        className={`drop${over ? ' over' : ''}`}
        onClick={() => fileRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          const file = e.dataTransfer.files[0];
          if (file) void readFile(file);
        }}
      >
        <FileUp size={28} />
        <b>Выберите или перетащите файл</b>
        <span className="small faint">
          CSV из Chrome, Edge, Firefox, Safari, Bitwarden или экспорт Arx (.json)
        </span>
      </button>
      <input
        ref={fileRef}
        type="file"
        accept=".csv,.json,text/csv,application/json"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void readFile(file);
        }}
      />
      <ErrorAlert error={fileError} />

      {pending?.kind === 'arx-locked' && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void unlockExport.run();
          }}
        >
          <Field label={`Пароль файла ${pending.fileName}`}>
            <PasswordInput value={exportPassword} onChange={setExportPassword} autoFocus />
          </Field>
          <ErrorAlert error={unlockExport.error} />
          <div>
            <Button type="submit" variant="primary" busy={unlockExport.busy}>
              Расшифровать
            </Button>
          </div>
        </form>
      )}

      {(pending?.kind === 'csv' || pending?.kind === 'arx') && (
        <div className="section">
          <div className="kv">
            <div className="kv-body stack-sm">
              <div>
                <b>{pending.fileName}</b>
                <span className="faint">
                  {' '}
                  · {pending.kind === 'csv' ? FORMAT_NAMES[pending.preview.format] : 'экспорт Arx'}
                </span>
              </div>
              <div>
                Новых записей: <b>{items.length}</b>
                {pending.kind === 'csv' && pending.preview.duplicates > 0 && (
                  <span className="muted"> · дубликатов пропущено: {pending.preview.duplicates}</span>
                )}
                {pending.kind === 'csv' && pending.preview.empty > 0 && (
                  <span className="muted"> · пустых строк: {pending.preview.empty}</span>
                )}
              </div>
            </div>
            <Button
              variant="primary"
              icon={<Upload size={15} />}
              busy={doImport.busy}
              disabled={items.length === 0}
              onClick={() => void doImport.run()}
            >
              Импортировать
            </Button>
          </div>
        </div>
      )}
      <ErrorAlert error={doImport.error} />

      {done !== null && (
        <div className="alert alert-success">
          <CheckCircle2 size={16} />
          <span>
            Импортировано записей: {done}. <b>Удалите CSV-файл</b> с диска и из корзины — в нём пароли в
            открытом виде.
          </span>
        </div>
      )}
    </div>
  );
}

type ExportFormat = 'encrypted' | 'json' | 'csv';

export function ExportPanel() {
  const vault = useVault();
  const platform = usePlatform();
  const snapshot = useSnapshot();
  const [format, setFormat] = useState<ExportFormat>('encrypted');
  const [master, setMaster] = useState('');
  const [filePassword, setFilePassword] = useState('');
  const [filePassword2, setFilePassword2] = useState('');

  const run = useAction(async () => {
    if (!(await vault.verifyPassword(master))) throw new Error('Неверный мастер-пароль');
    const entries = snapshot.entries.filter((e) => e.item.type === 'folder' || !e.item.trashedAt);
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'csv') {
      platform.download(`arx-export-${stamp}.csv`, exportChromeCsv(entries), 'text/csv');
    } else if (format === 'json') {
      platform.download(`arx-export-${stamp}.json`, exportPlainJson(entries), 'application/json');
    } else {
      if (filePassword.length < 8) throw new Error('Пароль файла — не короче 8 символов');
      if (filePassword !== filePassword2) throw new Error('Пароли файла не совпадают');
      platform.download(
        `arx-export-${stamp}.encrypted.json`,
        await exportEncryptedJson(entries, filePassword),
        'application/json',
      );
    }
    setMaster('');
    return true;
  });

  return (
    <form
      className="stack-lg"
      onSubmit={(e) => {
        e.preventDefault();
        void run.run();
      }}
    >
      <div className="stack-sm">
        {(
          [
            [
              'encrypted',
              'Arx, зашифрованный (.json)',
              'Резервная копия под отдельным паролем. Включает passkeys, 2FA, SSH-ключи и серверы.',
            ],
            [
              'json',
              'Arx, открытый (.json)',
              'Всё содержимое без шифрования, включая ключи passkeys и SSH и пароли серверов.',
            ],
            [
              'csv',
              'CSV в формате Chrome',
              'Только логины и пароли — для переноса в другой менеджер. Серверы, SSH-ключи и заметки не входят.',
            ],
          ] as const
        ).map(([value, title, hint]) => (
          <label key={value} className="row" style={{ alignItems: 'flex-start' }}>
            <input
              type="radio"
              name="format"
              checked={format === value}
              onChange={() => setFormat(value)}
              style={{ marginTop: 3 }}
            />
            <span>
              <div className="row-title">{title}</div>
              <div className="small faint">{hint}</div>
            </span>
          </label>
        ))}
      </div>
      {format !== 'encrypted' && (
        <div className="alert alert-warning">
          Файл будет содержать пароли в открытом виде. Храните его осторожно и удалите после использования.
        </div>
      )}
      {format === 'encrypted' && (
        <>
          <Field
            label="Пароль файла"
            hint="Понадобится при импорте. Не обязательно совпадает с мастер-паролем."
          >
            <PasswordInput value={filePassword} onChange={setFilePassword} autoComplete="new-password" />
          </Field>
          <Field label="Повторите пароль файла">
            <PasswordInput value={filePassword2} onChange={setFilePassword2} autoComplete="new-password" />
          </Field>
        </>
      )}
      <Field label="Мастер-пароль для подтверждения">
        <PasswordInput value={master} onChange={setMaster} />
      </Field>
      <ErrorAlert error={run.error} />
      <div>
        <Button
          type="submit"
          variant="primary"
          icon={<Download size={15} />}
          busy={run.busy}
          disabled={!master}
        >
          Экспортировать
        </Button>
      </div>
    </form>
  );
}
