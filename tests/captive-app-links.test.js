"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
test("captive contact links request installed apps on mobile without a web redirect",()=>{
 const html=fs.readFileSync(path.join(__dirname,"../index.html"),"utf8"),match=html.match(/<script>\s*([\s\S]*?)<\/script>/);
 assert.ok(match);assert.match(html,/id="whatsappLink"/);assert.match(html,/id="zaloLink"/);
 function run(userAgent){const elements={whatsappLink:{href:"https://wa.me/79853066666"},zaloLink:{href:"https://zalo.me/79853066666"}};vm.runInNewContext(match[1],{navigator:{userAgent},window:{},document:{getElementById(id){return elements[id];}}});return elements;}
 const android=run("Mozilla/5.0 (Linux; Android 14)");assert.match(android.whatsappLink.href,/^intent:\/\/send\?phone=79853066666#Intent;scheme=whatsapp;package=com\.whatsapp;end$/);assert.match(android.zaloLink.href,/^intent:\/\/zalo\.me\/79853066666#Intent;scheme=https;package=com\.zing\.zalo;end$/);
 const ios=run("Mozilla/5.0 (iPhone)");assert.match(ios.whatsappLink.href,/^whatsapp:\/\//);assert.match(ios.zaloLink.href,/^zalo:\/\//);
 const desktop=run("Mozilla/5.0 Windows");assert.match(desktop.whatsappLink.href,/^https:\/\/wa\.me/);assert.match(desktop.zaloLink.href,/^https:\/\/zalo\.me/);
});
