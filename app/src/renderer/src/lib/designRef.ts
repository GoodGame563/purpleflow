// Указатель на блок макета для чата: короткая метка-чип «⌖Кнопка «Купить»» и описание, по которому агент найдёт
// узел инструментами (адрес, фрейм, текст, размер, путь к файлу макета). Один и тот же — в «Дизайне» и в чате.
import type { PenNode } from '@purpleflow/design';
import { rootOf } from '../components/DesignCanvas';
import { TYPE_NAMES } from '../screens/DesignInspector';
import { pathOf } from './designDoc';

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Указатель на блок для чата: короткая метка-чип и описание, по которому агент найдёт узел инструментами. */
export function blockRef(n: PenNode, file: string): { label: string; full: string } {
  const kind = n.$.component ? 'Компонент' : (TYPE_NAMES[n.type] ?? n.type);
  const text =
    n.type === 'text'
      ? String(n.content ?? '')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  const title = (n.name ?? '').replace(/\s+/g, ' ').trim() || text || n.id || '';
  const short = title.length > 28 ? `${title.slice(0, 27)}…` : title;
  const path = pathOf(n);
  const frame = rootOf(n);
  const lines = [`Блок макета ${baseName(file)}: ${kind.toLowerCase()}${n.name ? ` «${n.name}»` : ''}, адрес узла \`${path}\``];
  if (frame && frame !== n) lines.push(`- во фрейме: ${frame.name ?? frame.id} (\`${frame.id}\`)`);
  if (text) lines.push(`- текст: «${text.length > 160 ? `${text.slice(0, 159)}…` : text}»`);
  if (n.$.component) lines.push(`- экземпляр компонента ${n.$.component}`);
  lines.push(`- размер: ${Math.round(n.$.w)}×${Math.round(n.$.h)}, на холсте: ${Math.round(n.$.ax)}, ${Math.round(n.$.ay)}`);
  lines.push(`- свойства — design_node с адресом \`${path}\``);
  // Путь к макету: вставили блок в обычный чат или задачу — макет подключится к агенту (только чтение).
  lines.push(`- файл макета: \`${file}\``);
  // Пробелы в имени — внутри «»: так метку узнаёт поле ввода.
  return { label: `${kind.replace(/\s+/g, '')}${short ? ` «${short.replace(/[«»]/g, '"')}»` : ''}`, full: lines.join('\n') };
}
