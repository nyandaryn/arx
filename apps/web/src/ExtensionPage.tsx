import { CopyButton } from '@arx/ui';
import { AlertTriangle, Download, Info } from 'lucide-react';
import { useEffect, useState } from 'react';

/** Linked with `?v=<hash>`: a CDN may tell browsers to keep the file for hours, whatever the server sends. */
const ARCHIVE_URL = '/downloads/arx-extension.zip';
const META_URL = '/downloads/extension.json';
const EXTENSIONS_PAGE = 'chrome://extensions';

interface ArchiveMeta {
  version: string;
  size: number;
  hash: string;
}

/** `undefined` while loading, `null` when this server has no archive. */
function useArchiveMeta(): ArchiveMeta | null | undefined {
  const [meta, setMeta] = useState<ArchiveMeta | null>();
  useEffect(() => {
    let cancelled = false;
    // A missing file answers with the app's HTML, which fails to parse: that is "no archive" as well.
    fetch(META_URL, { cache: 'no-cache' })
      .then((r) => r.json() as Promise<ArchiveMeta>)
      .catch(() => null)
      .then((m) => {
        if (!cancelled) setMeta(m);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return meta;
}

function formatSize(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
}

/** Chromium on a computer: the extension uses APIs that Firefox, Safari and mobile browsers lack. */
function browserIsSupported(): boolean {
  const ua = navigator.userAgent;
  return /Chrome\//.test(ua) && !/Mobile|Android/.test(ua);
}

export function ExtensionPage() {
  const meta = useArchiveMeta();
  const server = window.location.origin;
  return (
    <div className="stack-lg">
      <p className="muted">
        Заполняет логины на сайтах, предлагает сохранить новые пароли, подставляет коды 2FA и работает как
        passkey.
      </p>

      {!browserIsSupported() && (
        <div className="alert alert-warning">
          <AlertTriangle size={16} />
          <span>
            Расширение работает только на компьютере: в Chrome, Edge, Brave и других браузерах на основе
            Chromium версии 120 и новее.
          </span>
        </div>
      )}

      <div className="install-download">
        {meta ? (
          <>
            <a
              className="btn btn-primary"
              href={`${ARCHIVE_URL}?v=${meta.hash}`}
              download="arx-extension.zip"
            >
              <Download size={16} /> Скачать расширение
            </a>
            <span className="small muted">
              Версия {meta.version} · {formatSize(meta.size)}
            </span>
          </>
        ) : (
          meta === null && (
            <div className="alert alert-danger">
              <AlertTriangle size={16} />
              <span>На этом сервере нет архива расширения. Сервер собран без него.</span>
            </div>
          )
        )}
      </div>

      <div className="alert alert-info">
        <Info size={16} />
        <span>
          Chrome ставит в один клик только расширения из Chrome Web Store. Arx там не опубликован, поэтому
          установка ручная и занимает пару минут.
        </span>
      </div>

      <div className="section">
        <div className="section-title">Установка</div>
        <ol className="steps install-body install-steps">
          <li>
            Скачайте архив и распакуйте его в папку, которую не будете удалять или переносить: браузер
            загружает расширение прямо из неё.
          </li>
          <li>
            Откройте новую вкладку и вставьте адрес <code className="mono">{EXTENSIONS_PAGE}</code>{' '}
            <CopyButton value={EXTENSIONS_PAGE} what="Адрес страницы" sensitive={false} /> Ссылкой открыть его
            нельзя, это запрещает браузер.
          </li>
          <li>Включите «Режим разработчика» в правом верхнем углу страницы.</li>
          <li>
            Нажмите «Загрузить распакованное» и выберите папку из первого шага. Прямо в ней должен лежать файл{' '}
            <code className="mono">manifest.json</code>.
          </li>
          <li>
            Щёлкните значок Arx на панели браузера (сначала он лежит в меню расширений со значком пазла), в
            поле «Сервер» укажите <code className="mono">{server}</code>{' '}
            <CopyButton value={server} what="Адрес сервера" sensitive={false} /> и войдите.
          </li>
          <li>
            Перезагрузите вкладки, которые были открыты до установки: в них заработают заполнение и passkeys.
          </li>
        </ol>
      </div>

      <div className="section">
        <div className="section-title">Обновление</div>
        <p className="muted install-body">
          Скачайте архив заново и распакуйте в ту же папку с заменой файлов. Затем нажмите «Обновить» на
          странице <code className="mono">{EXTENSIONS_PAGE}</code>. Вход и данные сохранятся. Если распаковать
          в другую папку, браузер посчитает это новым расширением.
        </p>
      </div>
    </div>
  );
}
