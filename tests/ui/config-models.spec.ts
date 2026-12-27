import { expect, test } from './sharedPage';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Registered editor harness: projections/actions match each Rust adapter's
// describe/read/edit_inherited contract. It does not establish native loading.
let harness: string;
// One worker runs this file, so the editor page is built once and not again in every worker.
test.describe.configure({ mode: 'default' });
test.beforeAll(async () => {
  const entry = 'virtual:multi-model-editor-test';
  const source = `
    import React from 'react';
    import { flushSync } from 'react-dom';
    import { createRoot } from 'react-dom/client';
    import { piUiAdapter } from ${JSON.stringify(path.resolve('src/adapters/pi/index.ts'))};
    import { opencodeUiAdapter } from ${JSON.stringify(path.resolve('src/adapters/opencode/index.ts'))};
    import { kimiCodeUiAdapter } from ${JSON.stringify(path.resolve('src/adapters/kimi_code/index.ts'))};
    const tool = new URL(location.href).searchParams.get('tool');
    const blank = new URL(location.href).searchParams.has('blank');
    const initialProvider = new URL(location.href).searchParams.get('provider') ?? 'gateway';
    const pi = tool === 'pi', kimi = tool === 'kimi';
    const fields = (pi ? [
      ['name','显示名称','string'],['contextWindow','上下文上限','number'],['maxTokens','输出上限','number'],['reasoning','支持思考','boolean'],['input','输入类型','json',false,true],['thinkingLevelMap','模型思考档位映射','json',false,true],['defaultThinkingLevel','启动思考档位','string',false,true,['off','minimal','low','medium','high','xhigh','max']],
    ] : kimi ? [
      ['model','请求模型 ID','string',true],['provider','供应商 ID','string',true],['max_context_size','上下文上限','integer',true],['display_name','显示名称','string'],['max_input_size','输入上限','integer',false,true],['max_output_size','输出上限','integer',false,true],['capabilities','原生能力声明','string_list',false,false,['image_in','video_in','audio_in','thinking','always_thinking','tool_use','dynamically_loaded_tools']],['support_efforts','支持的思考档位','json',false,true],['default_effort','模型思考档位','string',false,true],['adaptive_thinking','自适应思考','boolean',false,true],['protocol','模型协议','string',false,true],['thinking.enabled','默认启用思考','boolean',false,true],['thinking.effort','默认思考档位','string',false,true],['thinking.keep','思考内容保留','string',false,true],
    ] : [
      ['name','显示名称','string'],['limit.context','上下文上限','integer'],['limit.output','输出上限','integer'],['reasoning','支持推理','boolean'],['modalities.input','输入模态','json',false,true],['modalities.output','输出模态','json',false,true],['options','模型选项','json',false,true],['variants','推理变体','json',false,true],
    ]).map(([id,label,kind,required,advanced,choices]) => ({ id,label,kind,required:required ?? false,advanced:advanced ?? false,choices:choices ?? [],minimum:['number','integer'].includes(kind)?1:null,defaultSource:'跟随原生默认',unavailableReason:null }));
    const descriptor={version:1,fields,operations:['configure_provider','select_provider','create','copy','rename','delete','default','set','reset',...(pi?['create_override']:kimi?[]:['small_default'])]};
    window.__actions=[];window.__validity={};window.__fail=false;window.__delay=false;
    function nested(values,field,value,reset) { const keys=field.split('.');let node=values;for(const key of keys.slice(0,-1))node=node[key]??(node[key]={});if(reset)delete node[keys.at(-1)];else node[keys.at(-1)]=value; }
    const model = id => ({id,kind:'model',fields:kimi?{provider:'gateway',model:'request-'+id,max_context_size:128000,extension:{keep:true}}:pi?{id,name:id,contextWindow:128000,maxTokens:16384,input:['text'],extension:{keep:true}}:{name:id,limit:{context:128000,output:16384},modalities:{input:['text'],output:['text']},extension:{keep:true}}});
    function Harness() {
      const [draft,setDraft]=React.useState({sessionId:'multi-editor-test',revision:0,scope:'global',profile:{},baselineFiles:{},issues:[],view:{providerId:blank?null:initialProvider,providers:blank?[]:[initialProvider,'other'],models:blank?[]:[model('first'),model('second')],defaultModel:null,smallModel:null,settings:{},connection:{baseUrl:blank?null:'https://example.test',protocol:pi?'openai-completions':kimi?'openai':'@ai-sdk/openai-compatible'},capabilityReason:'原生能力未核验'}});
      const [valid,setValid]=React.useState(true);
      window.__replaceView=fn=>setDraft(old=>({...old,revision:old.revision+1,view:fn(structuredClone(old.view))}));
      window.__replaceSession=()=>setDraft(old=>({...old,sessionId:'another-session',revision:0}));
      window.__setIssues=issues=>setDraft(old=>({...old,issues}));
      const onAction=async action=>{
        window.__actions.push(action);
        if(window.__delay)await new Promise(resolve=>{window.__release=resolve;});
        if(window.__fail)throw new Error('模拟原生动作失败');
        setDraft(old=>{
          const next=structuredClone(old), view=next.view, target=action.target;next.revision++;
          const model=view.models.find(model=>model.id===target.id && model.kind===target.kind);
          if(action.operation==='configure_provider'){view.providerId=target.provider;if(!view.providers.includes(target.provider))view.providers.push(target.provider);view.connection={baseUrl:action.value.baseUrl,protocol:action.value.interfaceFormat};}
          else if(action.operation==='select_provider'){view.providerId=target.provider;view.models=[];}
          else if(['create','create_override'].includes(action.operation))view.models.push({id:target.id,kind:target.kind,fields:action.value});
          else if(action.operation==='copy')view.models.push({...structuredClone(model),id:action.value});
          else if(action.operation==='rename'){model.id=action.value;if(view.defaultModel===target.id)view.defaultModel=action.value;}
          else if(action.operation==='delete')view.models=view.models.filter(model=>model.id!==target.id||model.kind!==target.kind);
          else if(action.operation==='default')view.defaultModel=target.id;
          else if(action.operation==='small_default')view.smallModel=target.id;
          else if(target.kind==='settings')nested(view.settings,kimi?action.field.slice('thinking.'.length):action.field,action.value,action.operation==='reset');
          else nested(model.fields,action.field,action.value,action.operation==='reset');
          return next;
        });
      };
      const onValidityChange=(field,valid)=>{window.__validity[field]=valid;setValid(Object.values(window.__validity).every(Boolean));};
      const Editor=(pi?piUiAdapter:kimi?kimiCodeUiAdapter:opencodeUiAdapter).configuration.Editor;
      return React.createElement('div',null,React.createElement(Editor,{draft,descriptor,onAction,onValidityChange}),React.createElement('button',{disabled:!valid},'保存配置'));
    }
    const root=createRoot(document.getElementById('root'));
    flushSync(()=>{root.render(React.createElement(React.StrictMode,null,React.createElement(Harness)));});
  `;
  const result = await build({ configFile: false, logLevel: 'silent', plugins: [react(), { name: 'multi-model-test', resolveId: id => id === entry ? `\0${entry}` : undefined, load: id => id === `\0${entry}` ? source : undefined }], build: { write: false, minify: false, cssCodeSplit: false, rollupOptions: { input: entry } } });
  const output = (Array.isArray(result) ? result[0] : result) as { output: { type: string; code?: string; source?: string | Uint8Array }[] };
  const code = output.output.filter(item => item.type === 'chunk').map(item => item.code).join('\n');
  const css = output.output.filter(item => item.type === 'asset').map(item => String(item.source)).join('\n');
  harness = `<html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script type="module">${code.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
});
test.beforeEach(async ({ page }) => {
  await page.route(/\/__multi_model_editor\?/, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: harness }));
});

test('blank provider shows the empty model state and offers apply only after an edit', async ({ page }) => {
  await page.goto('/__multi_model_editor?tool=pi&blank');
  await expect(page.getByText('还没有模型', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '设置供应商连接' })).toHaveCount(0);
  await page.getByLabel('供应商标识').fill('gateway');
  await expect(page.getByText('先填写请求地址', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '设置供应商连接' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '保存配置' })).toBeDisabled();
  await page.getByRole('button', { name: '取消连接修改' }).click();
  await expect(page.getByLabel('供应商标识')).toHaveValue('');
  await expect(page.getByRole('button', { name: '设置供应商连接' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存配置' })).toBeEnabled();
});

test('Kimi requires context at creation, rejects fractional values and cancels local validity', async ({ page }) => {
  await page.goto('/__multi_model_editor?tool=kimi');
  await page.getByRole('button', { name: '新增模型', exact: true }).click();
  const form = page.getByRole('group', { name: '新增模型表单' });
  await form.getByLabel('模型 alias').fill('friendly-alias');
  await form.getByLabel('请求模型 ID').fill('real/request/id');
  await expect(form.getByRole('button', { name: '创建模型' })).toBeDisabled();
  await form.getByLabel('上下文上限').fill('1.5');
  await expect(form.getByRole('alert')).toContainText('请输入有效数值');
  await expect(page.getByRole('button', { name: '保存配置' })).toBeDisabled();
  await form.getByRole('button', { name: '取消新增' }).click();
  await expect(page.getByRole('button', { name: '保存配置' })).toBeEnabled();
  await page.getByText('默认思考设置', { exact: true }).click();
  await page.getByLabel('默认启用思考').check();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __actions: unknown[] }).__actions)).toEqual([{ version: 1, target: { kind: 'settings' }, operation: 'set', field: 'thinking.enabled', value: true }]);
});

test('OpenCode edits options and modalities while preserving unknown native choices', async ({ page }) => {
  await page.goto('/__multi_model_editor?tool=opencode');
  await page.evaluate(() => (window as unknown as { __replaceView: (fn: (view: any) => any) => void }).__replaceView(view => { view.models[0].fields.modalities.input.push('future-format'); return view; }));
  const first = page.getByRole('article', { name: '模型 first', exact: true });
  await first.getByRole('button', { name: /^first(?: ·|$)/ }).click();
  const input = first.getByRole('group', { name: '输入模态' });
  await expect(input.getByLabel('future-format（原生值）')).toBeChecked();
  await input.getByLabel('图片', { exact: true }).check();
  await first.getByText('模型选项与推理变体', { exact: true }).click();
  await first.getByLabel('模型选项', { exact: true }).fill('{"temperature":0.7}');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __actions: unknown[] }).__actions)).toEqual([
    { version: 1, target: { kind: 'model', provider: 'gateway', id: 'first' }, operation: 'set', field: 'modalities.input', value: ['text', 'future-format', 'image'] },
    { version: 1, target: { kind: 'model', provider: 'gateway', id: 'first' }, operation: 'set', field: 'options', value: { temperature: 0.7 } },
  ]);
});

