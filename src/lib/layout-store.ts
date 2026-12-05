// 布局偏好 store：跨页面的纯前端设置，落 localStorage（与后端 settings.json 无关，
// 它管的是「本工具怎么干活」，这里管的是「界面长什么样」，重启浏览器内即时生效）。
//
// 口径：**默认限宽**（各页保持自己的 max-w-*），开启「占满宽度」后放开。
// 实现走 CSS 类：`<html class="page-full">` + index.css 里 `.page-shell` 的覆盖规则，
// 页面容器只需要挂一个 `page-shell` 类，不用在 React 里逐页拼条件 className。

import { create } from "zustand";
import { persist } from "zustand/middleware";

interface LayoutState {
  /** 页面容器是否占满可用宽度（默认 false = 按各页自己的 max-w 限宽）。 */
  fullWidth: boolean;
  setFullWidth: (v: boolean) => void;
}

/** 把开关状态同步到 `<html>` 的类上（CSS 据此放开 .page-shell 的限宽）。 */
function applyToDom(fullWidth: boolean) {
  document.documentElement.classList.toggle("page-full", fullWidth);
}

export const useLayoutStore = create<LayoutState>()(
  persist(
    (set) => ({
      fullWidth: false,
      setFullWidth: (v) => {
        applyToDom(v);
        set({ fullWidth: v });
      },
    }),
    {
      name: "twin-switch-layout",
      // 首次挂载（包括刷新后从 localStorage 恢复）同步一次 DOM 类
      onRehydrateStorage: () => (state) => {
        applyToDom(state?.fullWidth ?? false);
      },
    },
  ),
);

// 模块加载即应用一次：避免「恢复出来是开、但 DOM 类晚一拍才挂上」的闪烁。
const initial = useLayoutStore.getState().fullWidth;
applyToDom(initial);
