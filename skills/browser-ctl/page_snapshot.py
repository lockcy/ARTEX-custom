# -*- coding: utf-8 -*-
"""DOM 快照 + ref 表。

DrissionPage 没有内置的无障碍树快照，这里用一次 JS 走查产出等价物：
每个可交互/可读节点一个序号 ref，并带一条**可复用的唯一定位符**（pick），
后续 click/type/select 直接按 ref 解析回元素，不用 agent 再猜选择器。
"""
from __future__ import annotations

import threading
from typing import Dict, List, Optional

from engines.common import coerce_locator

_LOCK = threading.Lock()
_REFS: Dict[str, Dict[str, dict]] = {}

_JS = r"""
function esc(v){ try { return CSS.escape(String(v)); } catch (e) { return String(v); } }
function pick(el){
  if (el.id) return '#' + esc(el.id);
  var parts = [];
  var cur = el;
  while (cur && cur.nodeType === 1 && cur.tagName.toLowerCase() !== 'html') {
    if (cur.id) { parts.unshift('#' + esc(cur.id)); break; }
    var seg = cur.tagName.toLowerCase();
    var cn = (typeof cur.className === 'string' ? cur.className : '') || '';
    var cls = cn.trim().split(/\s+/).filter(function (c) { return /^[A-Za-z_][-\w]*$/.test(c); }).slice(0, 2);
    if (cls.length) seg += '.' + cls.map(esc).join('.');
    var par = cur.parentElement;
    if (par) {
      var same = Array.prototype.filter.call(par.children, function (c) { return c.tagName === cur.tagName; });
      if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
    }
    parts.unshift(seg);
    cur = cur.parentElement;
  }
  return parts.join(' > ');
}
var SEL = 'a,button,input,select,textarea,option:checked,form,[onclick],[role],[contenteditable="true"],' +
          '[tabindex]:not([tabindex="-1"]),h1,h2,h3,label,img[src],summary,details,[data-testid]';
var seen = [];
var i = 0;
var nodes = [];
var els;
try { els = document.querySelectorAll(SEL); } catch (e) { els = []; }
for (var k = 0; k < els.length && nodes.length < __MAX__; k++) {
  var el = els[k];
  if (seen.indexOf(el) >= 0) continue;
  seen.push(el);
  var r = el.getBoundingClientRect();
  var st;
  try { st = getComputedStyle(el); } catch (e) { st = {display: '', visibility: ''}; }
  if (st.display === 'none' || st.visibility === 'hidden') {
    if (!__HIDDEN__) continue;
  }
  if (r.width < 1 && r.height < 1 && !__HIDDEN__) continue;
  var name = (el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
              el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('name') ||
              (el.labels && el.labels.length ? el.labels[0].innerText : '') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  var text = '';
  try { text = (el.innerText || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 70); } catch (e) { text = ''; }
  var role = el.getAttribute('role') || '';
  if (!role) {
    var tn = el.tagName.toLowerCase();
    if (tn === 'a' && el.hasAttribute('href')) role = 'link';
    else if (tn === 'button') role = 'button';
    else if (tn === 'select') role = 'combobox';
    else if (tn === 'textarea') role = 'textbox';
    else if (tn === 'input') role = (el.type === 'password') ? 'textbox/password' : 'textbox';
    else if (/^h[1-4]$/.test(tn)) role = 'heading';
    else if (tn === 'img') role = 'img';
    else if (tn === 'form') role = 'form';
  }
  i++;
  var rec = {ref: i, role: role, tag: el.tagName.toLowerCase(),
             type: el.type || '', name: name, text: text,
             pick: pick(el), vis: st.display !== 'none' && st.visibility !== 'hidden'};
  if (el.hasAttribute('href')) rec.href = String(el.getAttribute('href')).slice(0, 200);
  if (el.id) rec.id = el.id;
  if (el.name) rec.nm = el.name;
  if (el.tagName.toLowerCase() === 'input') {
    rec.disabled = !!el.disabled;
    if (el.type === 'checkbox' || el.type === 'radio') rec.checked = !!el.checked;
    if (el.type === 'password') rec.value = '(密码框，不回显)';
  }
  if (el.tagName.toLowerCase() === 'form' && el.action) rec.action = String(el.action).slice(0, 200);
  nodes.push(rec);
}
var out = {title: document.title || '', url: location.href,
           ready: document.readyState, doctype: (document.doctype ? document.doctype.name : ''),
           nodes: nodes, scroll: [window.scrollY || 0, document.body ? document.body.scrollHeight : 0]};
var metas = {};
try {
  document.querySelectorAll('meta[name]').forEach(function (m) {
    var n = (m.getAttribute('name') || '').toLowerCase();
    if (n.indexOf('csrf') >= 0 || n === 'generator' || n === 'viewport') metas[n] = (m.getAttribute('content') || '').slice(0, 60);
  });
} catch (e) {}
out.metas = metas;
out.counts = {a: document.querySelectorAll('a[href]').length,
              form: document.querySelectorAll('form').length,
              input: document.querySelectorAll('input').length};
return out;
"""


def _script(max_nodes: int, include_hidden: bool) -> str:
    return (_JS.replace("__MAX__", str(int(max_nodes)))
               .replace("__HIDDEN__", "true" if include_hidden else "false"))


def render(payload: dict) -> str:
    """把快照渲染成给 LLM 读的紧凑文本（比 JSON 省一半 token）。"""
    scroll = payload.get("scroll") or [0, 0]
    counts = payload.get("counts") or {}
    lines = [f"# {payload.get('title','')}",
             f"url: {payload.get('url','')}",
             f"readyState: {payload.get('ready','')}  "
             f"links:{counts.get('a',0)} forms:{counts.get('form',0)} inputs:{counts.get('input',0)}  "
             f"scroll {scroll[0]}/{scroll[1]}"]
    if payload.get("metas"):
        lines.append("meta: " + ", ".join(f"{k}={v}" for k, v in payload["metas"].items()))
    lines.append("")
    for node in payload.get("nodes", []):
        bits = [f"[{node['ref']}]", node.get("role") or node.get("tag", "")]
        if node.get("name"):
            bits.append(f'"{node["name"]}"')
        if node.get("text") and node.get("text") != node.get("name"):
            bits.append(node["text"])
        if node.get("href"):
            bits.append(f"-> {node['href']}")
        if node.get("action"):
            bits.append(f"form:{node['action']}")
        if node.get("id"):
            bits.append(f"#{node['id']}")
        if node.get("type") and node["type"] not in ("text",):
            bits.append(f"type={node['type']}")
        if node.get("disabled"):
            bits.append("(disabled)")
        if node.get("checked"):
            bits.append("(checked)")
        if not node.get("vis", True):
            bits.append("(不可见)")
        lines.append("- " + " ".join(bits))
    if not payload.get("nodes"):
        lines.append("(无可交互节点；用 browser_evaluate 看 document.body.innerText)")
    return "\n".join(lines)


def take_snapshot(tab, max_nodes: int = 400, include_hidden: bool = False) -> dict:
    """走查 DOM，登记 ref 表，返回 {payload, text, count}。"""
    raw = tab.run_js(_script(max_nodes, include_hidden))
    if not isinstance(raw, dict):
        raise RuntimeError("快照脚本未返回对象（页面可能正在跳转或被 CSP 限制）")
    raw["url"] = raw.get("url") or tab.url
    raw["title"] = raw.get("title") or tab.title
    registry: Dict[str, dict] = {}
    for node in raw.get("nodes", []):
        registry[str(node["ref"])] = {
            "pick": node.get("pick", ""),
            "tag": node.get("tag", ""),
            "role": node.get("role", ""),
            "name": node.get("name", ""),
            "text": node.get("text", ""),
            "href": node.get("href", ""),
        }
    with _LOCK:
        _REFS[str(tab.tab_id)] = registry
    return {"payload": raw, "text": render(raw), "count": len(registry)}


def refs(tab_id: str) -> Dict[str, dict]:
    with _LOCK:
        return dict(_REFS.get(str(tab_id), {}))


def locator_for(tab_id: str, ref) -> str:
    """ref → DrissionPage 定位符；非 ref 的输入按选择器直接透传。"""
    entry = refs(tab_id).get(str(ref))
    if entry and entry.get("pick"):
        return "css:" + entry["pick"]
    return coerce_locator(ref)


def forget(tab_id) -> None:
    with _LOCK:
        _REFS.pop(str(tab_id), None)


def describe(tab_id: str, ref) -> Optional[dict]:
    return refs(tab_id).get(str(ref))
