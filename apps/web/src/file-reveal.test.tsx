import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { remarkLocalPaths } from './file-reveal';

it('turns only local prose, inline code and file links into host actions', () => {
  const render = (text:string) => renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkLocalPaths]}>{text}</ReactMarkdown>);
  expect(render('输出：D:/My Files/报告.pdf。')).toContain('My%20Files%2F');
  expect(render('[报告](D:/a.docx)')).toContain('D%3A%2Fa.docx');
  for (const input of ['输出：C:\\报告\\结果.docx。','[report](file:///C:/My%20Files/out.txt)','`/home/me/test file.txt`','[src](./src/app.ts:15)']) {
    expect(render(input)).toContain('#host-path=');
  }
  for (const input of ['https://example.org/home/me','    C:\\report.txt','[share](file://server/share)','[link](https://example.com/a)']) {
    expect(render(input)).not.toContain('#host-path=');
  }
});
