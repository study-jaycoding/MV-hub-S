import { useT } from "../../../lib/i18n";

export function Pick({ name, value, options, onPick, placeholder, className }: { placeholder?: string; className?: string; name: string; value: string; options: ReadonlyArray<readonly [string, string]>; onPick: (value: string) => void }) {
  const t = useT();
  return (
    <select className={className} aria-label={name} value={value} onChange={event => onPick(event.target.value)}>
      {/* 목록에 없는 값(불러온 파일의 옛 값)을 첫 항목인 것처럼 보이지 않게 한다 */}
      {!options.some(([id]) => id === value) && <option value={value} disabled>{placeholder || t("고르기")}</option>}
      {options.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
  );
}
