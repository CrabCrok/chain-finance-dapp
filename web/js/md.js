/**
 * MiniMarkdown —— 一个够用的极简 Markdown 渲染器（约 120 行）。
 * 同一份文件同时供浏览器 <script> 与 Node 服务端 require 使用，避免两份实现不一致。
 *
 * 支持：标题、粗体、行内代码、链接、无序/有序列表、表格、引用、分割线、代码块。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.MiniMarkdown = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function inline(text) {
    let out = escapeHtml(text);
    out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    return out;
  }

  function isTableSeparator(line) {
    return /^\s*\|?[\s:-]*-{2,}[\s:|-]*\|?\s*$/.test(line) && line.indexOf("-") !== -1;
  }

  function splitRow(line) {
    let row = line.trim();
    if (row.startsWith("|")) row = row.slice(1);
    if (row.endsWith("|")) row = row.slice(0, -1);
    return row.split("|").map((cell) => cell.trim());
  }

  function render(markdown) {
    const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
    const html = [];
    let index = 0;

    while (index < lines.length) {
      const line = lines[index];

      // 代码块
      if (/^\s*```/.test(line)) {
        const buffer = [];
        index += 1;
        while (index < lines.length && !/^\s*```/.test(lines[index])) {
          buffer.push(lines[index]);
          index += 1;
        }
        index += 1;
        html.push(`<pre class="md-code"><code>${escapeHtml(buffer.join("\n"))}</code></pre>`);
        continue;
      }

      // 空行
      if (!line.trim()) {
        index += 1;
        continue;
      }

      // 标题
      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        const level = heading[1].length;
        html.push(`<h${level} class="md-h${level}">${inline(heading[2])}</h${level}>`);
        index += 1;
        continue;
      }

      // 分割线
      if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
        html.push('<hr class="md-hr" />');
        index += 1;
        continue;
      }

      // 表格
      if (line.includes("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
        const headers = splitRow(line);
        index += 2;
        const rows = [];
        while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
          rows.push(splitRow(lines[index]));
          index += 1;
        }
        const head = headers.map((cell) => `<th>${inline(cell)}</th>`).join("");
        const body = rows
          .map(
            (row) =>
              `<tr>${headers
                .map((_, column) => `<td>${inline(row[column] === undefined ? "" : row[column])}</td>`)
                .join("")}</tr>`
          )
          .join("");
        html.push(
          `<div class="md-table-wrap"><table class="md-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`
        );
        continue;
      }

      // 引用
      if (/^\s*>\s?/.test(line)) {
        const buffer = [];
        while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
          buffer.push(lines[index].replace(/^\s*>\s?/, ""));
          index += 1;
        }
        html.push(`<blockquote class="md-quote">${inline(buffer.join(" "))}</blockquote>`);
        continue;
      }

      // 无序列表
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
          items.push(lines[index].replace(/^\s*[-*+]\s+/, ""));
          index += 1;
        }
        html.push(`<ul class="md-list">${items.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
        continue;
      }

      // 有序列表
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) {
          items.push(lines[index].replace(/^\s*\d+\.\s+/, ""));
          index += 1;
        }
        html.push(`<ol class="md-list">${items.map((item) => `<li>${inline(item)}</li>`).join("")}</ol>`);
        continue;
      }

      // 普通段落
      const paragraph = [];
      while (
        index < lines.length &&
        lines[index].trim() &&
        !/^(#{1,4})\s+/.test(lines[index]) &&
        !/^\s*[-*+]\s+/.test(lines[index]) &&
        !/^\s*\d+\.\s+/.test(lines[index]) &&
        !/^\s*>\s?/.test(lines[index]) &&
        !/^\s*```/.test(lines[index]) &&
        !/^\s*(---|\*\*\*)\s*$/.test(lines[index])
      ) {
        paragraph.push(lines[index].trim());
        index += 1;
      }
      if (paragraph.length) {
        html.push(`<p class="md-p">${inline(paragraph.join(" "))}</p>`);
      }
    }

    return html.join("\n");
  }

  return { render, escapeHtml };
});
