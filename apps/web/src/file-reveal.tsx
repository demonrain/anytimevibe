import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from './i18n/I18nProvider';

const prefix = '#host-path=';
function localPath(raw: string, link = false) {
  let value = raw;
  if (link) {
    if (/^file:/i.test(value) && !/^file:\/\/\//i.test(value)) return;
    try { value = decodeURIComponent(value.replace(/^file:\/\//i, '')); } catch { return; }
    value = value.replace(/^\/(?=[a-z]:[\\/])/i,'').replace(/#L\d+(?:-L?\d+)?$/, '');
  }
  if (!/^(?:[a-z]:[\\/]|\/(?!\/)|\.[\\/])/i.test(value) && !(link && /^[\w.-]+\/[\w./ -]+$/.test(value))) return;
  if (/^[\\/]{2}|[\x00-\x1f]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) return;
  return value.replace(/:\d+(?::\d+)?$/, '');
}

type Node = {type:string; value?:string; url?:string; children?:Node[]};
// Link before ReactMarkdown sanitizes drive letters. Never transform code blocks or web URLs.
export function remarkLocalPaths() {
  function walk(node: Node) {
    if (!node.children) return;
    node.children = node.children.flatMap((child): Node[] => {
      const link = (path:string, label:string): Node => ({type:'link',url:prefix+encodeURIComponent(path),children:[{type:'text',value:label}]});
      if (child.type === 'link') {
        const path = localPath(child.url || '', true);
        return [path ? {...child,url:prefix+encodeURIComponent(path)} : child];
      }
      if (child.type === 'linkReference') return [child];
      const text = child.value || '';
      if (child.type === 'inlineCode') {
        const path = localPath(text);
        return [path ? link(path,text) : child];
      }
      if (child.type !== 'text') { walk(child); return [child]; }
      const parts:Node[] = [];
      let start = 0;
      const pattern = /(?:^|[\s（(【：，、"'“])((?:[a-z]:[\\/]|\/(?!\/)|\.[\\/])(?:[^\r\n<>|"'，。；！？、）】”():]{1,512}?\.[a-z0-9]{1,12}(?=$|[\s，。；！？、）】”"',;)]|\.$)|[^\s<>|"'，。；！？、）】”()]+))/gi;
      for (const match of text.matchAll(pattern)) {
        const raw = match[1]!;
        const label = raw.replace(/[.,;!?]+$/, '');
        const path = localPath(label);
        if (!path) continue;
        const offset = match.index! + match[0].length - raw.length;
        if (offset > start) parts.push({type:'text',value:text.slice(start,offset)});
        parts.push(link(path,label));
        start = offset + label.length;
      }
      if (!start) return [child];
      if (start < text.length) parts.push({type:'text',value:text.slice(start)});
      return parts;
    });
  }
  return walk;
}

export function pathFromLink(href:string) {
  if (!href.startsWith(prefix)) return;
  try { return decodeURIComponent(href.slice(prefix.length)); } catch { return; }
}
const Context = createContext<((path:string) => void) | null>(null);
export function RevealName({path, children}:{path:string; children:ReactNode}) {
  const reveal = useContext(Context);
  const {locale} = useI18n();
  if (!reveal) return <span title={path}>{children}</span>;
  return <button className="md-reveal" type="button" title={(locale==='en'?'Show on task host':'在任务主机上定位')+' · '+path}
    onClick={() => reveal(path)}>{children}</button>;
}

type Props = {
  hostId:string; hostName:string; enabled:boolean; children:ReactNode;
  send:(path:string)=>Promise<string>; result:{commandId:string;error?:string|undefined}|undefined;
};
export function RevealProvider({hostId,hostName,enabled,send,result,children}:Props) {
  const {locale} = useI18n();
  const en = locale === 'en';
  const dialog = useRef<HTMLDialogElement>(null);
  const [target,setTarget] = useState('');
  const [pending,setPending] = useState('');
  const [notice,setNotice] = useState('');
  const local = 'reveal-local-host';
  useEffect(() => {
    if (!pending) return;
    if (result?.commandId === pending) {
      setNotice(result.error || (en?'Sent to ':'已发送至 ')+hostName);
      setPending('');
      return;
    }
    const timer = setTimeout(() => { setPending(''); setNotice(en?'No response from host':'主机未响应，请检查客户端连接'); },12000);
    return () => clearTimeout(timer);
  },[pending,result,en,hostName]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''),4500);
    return () => clearTimeout(timer);
  },[notice]);
  async function submit(path:string, remember=false) {
    dialog.current?.close();
    if (!enabled || pending) return;
    if (remember) sessionStorage.setItem(local,hostId);
    try { setPending(await send(path)); } catch (error) { setNotice(String(error)); }
  }
  function reveal(path:string) {
    if (sessionStorage.getItem(local) === hostId) { void submit(path); return; }
    setTarget(path);
    dialog.current?.showModal();
  }
  return <Context.Provider value={enabled ? reveal : null}>
    {children}
    <dialog ref={dialog} className="reveal-dialog">
      <strong>{en?'Show in file manager on ':'在任务主机上定位 · '}{hostName}</strong>
      <p>{target}</p>
      <p>{en?'If this is a remote host, its file manager will open there.':'如果这是远程电脑，文件管理器将在那台电脑上打开。'}</p>
      <div><button onClick={()=>dialog.current?.close()}>{en?'Cancel':'取消'}</button>
        <button onClick={()=>void submit(target,true)}>{en?'This PC · remember for tab':'这是本机 · 本标签页记住'}</button>
        <button onClick={()=>void submit(target)}>{en?'Show once':'仅本次定位'}</button></div>
    </dialog>
    {(notice || pending) && <div role="status" className="reveal-notice">{pending ? (en?'Locating…':'正在定位…') : notice}</div>}
  </Context.Provider>;
}
