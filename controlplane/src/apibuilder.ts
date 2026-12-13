import { html, type Raw } from './views';
import { API_DOCS } from './pages.apisteps';

/** The markup of the API step builder (public/apibuilder.js fills it in). The steps text, as JSON, is the one field the form submits. */
export const apiBuilder = (stepsText: string): Raw =>
  html`<div id="apib"><div class="apib-top"><b>API steps</b>
    <a class="apidocs" href="${API_DOCS}" target="_blank" rel="noopener">How API checks work</a>
    <button type="button" class="sm" id="apibjson">Edit as JSON</button></div>
    <p class="mut">Requests run in order. Say what each one sends and what must be true of the answer; a value from one response can be used in the next. Keep secrets out of the steps themselves: write <span class="mono">{{secret.NAME}}</span> and add the secret under Settings.</p>
    <p class="apib-warn" id="apibmsg" role="status"></p>
    <div id="apibsteps"></div>
    <p><button type="button" class="sm" id="apibadd">+ Add a step</button></p>
    <div id="apibjsonbox" hidden><p class="mut">The same steps as JSON. <span class="mono">assert</span> lines read like <span class="mono">status = 200</span> or <span class="mono">json $.token exists</span>.</p></div>
    <textarea id="apibtext" name="cfg_steps" rows="14" spellcheck="false" aria-label="Steps as JSON" class="apib-json" hidden>${stepsText}</textarea>
    <script src="/assets/apibuilder.js" defer></script></div>`;
