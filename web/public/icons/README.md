# PWA Icons

本目录的 PNG 图标是**已提交的静态文件**，构建不会重新生成。

## 文件

- `icon-{48,72,96,128,144,152,192,384,512}.png`：标准 PWA 图标
- `icon-512-maskable.png`：maskable 图标（512×512，四周留白）
- `apple-touch-icon-180.png`：Apple Touch Icon
- `logo-1024.png`：高清源图（仅作替换图标时的参考/素材）

## 更新图标

图标生成脚本已移除（连同 `sharp` 开发依赖）。需要更新时，手工替换上述 PNG：

1. 用设计工具（Figma、Sketch 等）按各尺寸导出 PNG，或从 `logo-1024.png` 等比例缩放
2. 覆盖本目录中对应文件
3. maskable 图标保持 512×512，主体内容居中且四周留白

以前的可选回退源 `../favicon.svg` 不再被任何脚本使用。
