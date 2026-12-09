import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {PDFDocument} from 'pdf-lib';
import {collectionType,monthlyType} from '../public/quote-totals.js';
test.use({channel:'chromium'});
const longService='Manual de Marca - Contenidos: 01. Introducción y concepto de marca. 02. Sistema de logotipos - Usos correctos & incorrectos. Positivo/Negativo. 03. Paleta cromática. 04. Sistema tipográfico. 05. Elementos gráficos complementarios y universo visual. 08. Aplicaciones de identidad. 09. Archivos finales.';

async function createQuote(request,type='Diseño'){
 const client=await (await request.post('/api/clients',{data:{name:'Cliente PDF'}})).json();
 const response=await request.post('/api/quotes',{data:{clientId:client.id,type,title:'Acceso PDF '+type,number:'PDF-TEST',status:'Borrador',paid:0,date:'2026-12-09',items:[{service:type==='Diseño'?longService:'Diseño',quantity:1,price:200000}],...(type===collectionType?{collectionTypologies:6,hadConsultation:false}:{})}});
 expect(response.ok()).toBe(true);
 return response.json();
}
async function openQuote(page,quote){
 await page.goto('/');
 await page.getByRole('button',{name:'Presupuestos',exact:true}).click();
 await page.locator(`[data-action="print"][data-id="${quote.id}"]`).click();
}
async function expectPDFViewer(page){
 // Wait for Chromium's actual PDF plugin, not merely a visible iframe or a 200 response.
 await expect.poll(async()=>{
  for(const frame of page.frames())if(await frame.locator('embed[type="application/x-google-chrome-pdf"]').count())return true;
  return false;
 }).toBe(true);
}

for(const [type,pages] of [['Diseño',1],['Branding',12],[collectionType,12],[monthlyType,1]]){
 test(type+': vista previa, otra pestaña y descargas con bloqueo de incrustación en el servidor',async({page,request})=>{
  const q=await createQuote(request,type),violations=[];
  page.on('console',message=>{if(/Refused|Content Security Policy|violates/.test(message.text()))violations.push(message.text());});
  // A deployment/proxy can add frame restrictions even though authenticated fetch is allowed.
  await page.route('**/api/quotes/*/pdf?*',async route=>{
   const response=await route.fetch();
   await route.fulfill({response,headers:{...response.headers(),'x-frame-options':'DENY','content-security-policy':"default-src 'none'; frame-ancestors 'none'"}});
  });
  await openQuote(page,q);
  await expect(page.locator('.pdf-preview')).toBeVisible();
  await expectPDFViewer(page);
  const popupPromise=page.waitForEvent('popup');
  await page.getByRole('link',{name:'Abrir PDF en otra pestaña'}).click();
  const popup=await popupPromise;
  await expectPDFViewer(popup);
  await popup.close();
  for(const editable of [false,true]){
   const downloadPromise=page.waitForEvent('download');
   await page.getByRole('button',{name:editable?'Descargar PDF editable':'Descargar PDF final',exact:true}).click();
   const download=await downloadPromise;
   expect(await download.failure()).toBeNull();
   expect(download.suggestedFilename()).toBe('BOGA-PDF-TEST'+(editable?'-editable':'')+'.pdf');
   const pdf=await PDFDocument.load(await readFile(await download.path()));
   expect(pdf.getPageCount()).toBe(pages);
   if(editable)expect(pdf.getForm().getFields().length).toBeGreaterThan(0);
   else expect(pdf.getForm().getFields()).toHaveLength(0);
  }
  expect(violations).toEqual([]);
 });
}

for(const failure of [
 {name:'sesión vencida',status:401,contentType:'application/json',body:'{"error":"Sesión vencida"}',message:'Tu sesión terminó. Volvé a iniciar sesión.'},
 {name:'presupuesto eliminado',status:404,contentType:'application/json',body:'{"error":"Presupuesto inexistente."}',message:'Presupuesto inexistente.'},
 {name:'datos que no entran en la plantilla',status:422,contentType:'application/json',body:'{"error":"Acortá las descripciones."}',message:'Acortá las descripciones.'},
 {name:'error HTML del proxy',status:502,contentType:'text/html',body:'<h1>Bad Gateway</h1>',message:'No se pudo obtener el PDF. Volvé a intentar.'},
 {name:'respuesta HTML exitosa',status:200,contentType:'text/html',body:'<h1>Ingresar</h1>',message:'El servidor no devolvió un PDF válido. Volvé a intentar.'},
 {name:'PDF vacío',status:200,contentType:'application/pdf',body:'',message:'El servidor no devolvió un PDF válido. Volvé a intentar.'},
 {name:'conexión interrumpida',network:true,message:'No se pudo conectar para obtener el PDF. Revisá tu conexión y volvé a intentar.'}
]){
 test(failure.name+': muestra el error y permite volver a descargar',async({page,request})=>{
  const q=await createQuote(request),downloads=[];
  page.on('download',download=>downloads.push(download));
  await page.route('**/api/quotes/*/pdf?*',route=>failure.network?route.abort():route.fulfill({status:failure.status,contentType:failure.contentType,body:failure.body}));
  await openQuote(page,q);
  await expect(page.locator('#pdf-status')).toHaveText(failure.message);
  await expect(page.locator('.pdf-preview')).toBeHidden();
  await expect(page.getByRole('link',{name:'Abrir PDF en otra pestaña'})).toBeHidden();
  const button=page.getByRole('button',{name:'Descargar PDF final',exact:true});
  await button.click();
  await expect(page.locator('#toast')).toHaveText(failure.message);
  await expect(button).toBeEnabled();
  expect(downloads).toHaveLength(0);
  await page.unroute('**/api/quotes/*/pdf?*');
  const downloaded=page.waitForEvent('download');
  await button.click();
  expect(await (await downloaded).failure()).toBeNull();
 });
}

test('cerrar una vista previa pendiente no modifica el siguiente modal',async({page,request})=>{
 const q=await createQuote(request);
 let release;
 const pending=new Promise(resolve=>{release=resolve;});
 await page.route('**/api/quotes/*/pdf?*',async route=>{await pending;await route.abort().catch(()=>{});});
 await openQuote(page,q);
 await expect(page.locator('#pdf-status')).toHaveText('Preparando PDF…');
 await page.getByRole('button',{name:'Editar datos',exact:true}).click();
 release();
 await expect(page.getByRole('heading',{name:'Editar presupuesto',exact:true})).toBeVisible();
 await expect(page.locator('.pdf-preview')).toHaveCount(0);
 await expect(page.locator('#pdf-status')).toHaveCount(0);
});
