import type { ShieldStatus } from "./queries/shared.ts";

const shieldColorByStatus: Record<ShieldStatus, string> = {
  passing: "#15803d",
  failing: "#b91c1c",
  running: "#1d4ed8",
  unknown: "#475569",
};

function stripXmlInvalidControls(input: string): string {
  let result = "";
  let lastIndex = 0;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    const isInvalid =
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f);
    if (isInvalid) {
      result += input.slice(lastIndex, index);
      lastIndex = index + 1;
    }
  }
  return lastIndex === 0 ? input : result + input.slice(lastIndex);
}

function escapeXml(input: string): string {
  let result = "";
  let lastIndex = 0;
  for (let index = 0; index < input.length; index += 1) {
    let replacement: string | null = null;
    switch (input.charCodeAt(index)) {
      case 38:
        replacement = "&amp;";
        break;
      case 60:
        replacement = "&lt;";
        break;
      case 62:
        replacement = "&gt;";
        break;
      case 34:
        replacement = "&quot;";
        break;
      case 39:
        replacement = "&#39;";
        break;
      default:
        break;
    }
    if (replacement !== null) {
      result += input.slice(lastIndex, index) + replacement;
      lastIndex = index + 1;
    }
  }
  return lastIndex === 0 ? input : result + input.slice(lastIndex);
}

export function renderShieldSvg(label: string, status: ShieldStatus): string {
  const labelText = label.length > 0 ? label : "status";
  const statusText = status;
  const labelWidth = Math.max(44, Math.round(labelText.length * 6.8 + 14));
  const statusWidth = Math.max(54, Math.round(statusText.length * 6.8 + 14));
  const totalWidth = labelWidth + statusWidth;
  const labelX = (labelWidth / 2).toFixed(1);
  const statusX = (labelWidth + statusWidth / 2).toFixed(1);
  const escapedLabel = escapeXml(stripXmlInvalidControls(labelText));
  const escapedStatus = escapeXml(statusText);
  const statusColor = shieldColorByStatus[status];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${escapedLabel}: ${escapedStatus}">`,
    `<title>${escapedLabel}: ${escapedStatus}</title>`,
    `<rect width="${labelWidth}" height="20" fill="#334155"/>`,
    `<rect x="${labelWidth}" width="${statusWidth}" height="20" fill="${statusColor}"/>`,
    `<g fill="#ffffff" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="11">`,
    `<text x="${labelX}" y="14">${escapedLabel}</text>`,
    `<text x="${statusX}" y="14">${escapedStatus}</text>`,
    `</g>`,
    `</svg>`,
  ].join("");
}

export function respondShield(label: string, status: ShieldStatus): Response {
  return new Response(renderShieldSvg(label, status), {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
