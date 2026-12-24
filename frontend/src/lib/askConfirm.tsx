import { createRoot } from "react-dom/client";
import { HostConfirm } from "../components/common/HostConfirm";
import { t } from "./i18n";

export interface ConfirmOptions {
  title?: string;
  confirmLabel?: string;
  danger?: boolean;
  accent?: boolean;
}

// 창마다 한 줄. 앞 창의 모달·키 처리와 초점 복귀를 끝낸 뒤 다음 창을 붙인다.
const queue: Array<() => void> = [];

function ask(message: string, options: ConfirmOptions, notice: boolean): Promise<boolean> {
  return new Promise(resolve => {
    const show = () => {
      const node = document.createElement("div");
      document.body.append(node);
      const root = createRoot(node);
      const finish = (accepted: boolean) => {
        if (queue[0] !== show) return;
        root.unmount();
        node.remove();
        queue.shift();
        resolve(accepted);
        queue[0]?.();
      };
      const title = options.title ?? t(notice ? "알림" : "확인");
      root.render(
        <HostConfirm label={title} title={title} confirmLabel={t(options.confirmLabel ?? "확인")}
          cancelLabel={notice ? null : t("취소")} danger={options.danger ?? false} accent={options.accent}
          onConfirm={() => finish(true)} onCancel={() => finish(false)}>
          {message}
        </HostConfirm>,
      );
    };
    if (queue.push(show) === 1) show();
  });
}

export function askConfirm(message: string, options: ConfirmOptions = {}): Promise<boolean> {
  return ask(message, options, false);
}

export async function askNotice(message: string, options: Omit<ConfirmOptions, "confirmLabel"> = {}): Promise<void> {
  await ask(message, options, true);
}
