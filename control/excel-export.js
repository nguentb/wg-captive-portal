const CaptiveExcel = (() => {
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006';
  const encoder = new TextEncoder();
  const crcTable = Uint32Array.from({length:256}, (_, value) => {
    for(let bit=0;bit<8;bit++) value=(value>>>1)^((value&1)?0xedb88320:0);
    return value;
  });

  function xmlText(value) {
    return String(value ?? '').replace(/_x[0-9a-f]{4}_/gi, match=>'_x005F_'+match.slice(1))
      .replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu,'\ufffd')
      .replace(/[&<>\r]/g, char=>({'&':'&amp;','<':'&lt;','>':'&gt;','\r':'&#13;'})[char]);
  }

  // A small ZIP archive using the stored method, with one central entry per XML part.
  function zip(parts) {
    const files=[], central=[];
    let offset=0, directorySize=0;
    for(const [path, xml] of Object.entries(parts)) {
      const name=encoder.encode(path);
      const data=encoder.encode('<?xml version="1.0" encoding="UTF-8"?>'+xml);
      let crc=0xffffffff;
      for(const byte of data) crc=(crc>>>8)^crcTable[(crc^byte)&255];
      crc=(crc^0xffffffff)>>>0;
      const local=new DataView(new ArrayBuffer(30));
      const entry=new DataView(new ArrayBuffer(46));
      local.setUint32(0,0x04034b50,true);
      entry.setUint32(0,0x02014b50,true);
      entry.setUint16(4,20,true);
      for(const [header, start] of [[local,4],[entry,6]]) {
        header.setUint16(start,20,true);
        header.setUint16(start+8,33,true); // 1980-01-01 in DOS date format.
        header.setUint32(start+10,crc,true);
        header.setUint32(start+14,data.length,true);
        header.setUint32(start+18,data.length,true);
        header.setUint16(start+22,name.length,true);
      }
      entry.setUint32(42,offset,true);
      files.push(local.buffer,name,data);
      central.push(entry.buffer,name);
      offset+=30+name.length+data.length;
      directorySize+=46+name.length;
    }
    const end=new DataView(new ArrayBuffer(22));
    end.setUint32(0,0x06054b50,true);
    end.setUint16(8,central.length/2,true);
    end.setUint16(10,central.length/2,true);
    end.setUint32(12,directorySize,true);
    end.setUint32(16,offset,true);
    return new Blob([...files,...central,end.buffer],{type:mime});
  }

  function expiry(value) {
    if(!value)return '';
    const date=new Date(value);
    if(!Number.isFinite(date.getTime()))return 'Hạn không hợp lệ';
    // Excel has no timezone. Keep the same local clock time as in Captive.
    const localTime=date.getTime()-date.getTimezoneOffset()*60_000;
    const serial=localTime/86_400_000+25569;
    if(serial<61||serial>=2958466)return date.toLocaleString('vi-VN');
    return serial;
  }

  function create(clients) {
    if(clients.length>=1048576)throw Error('Danh sách vượt giới hạn số dòng của Excel.');
    const statuses={active:'Đang hoạt động',expired:'Hết hạn',disabled:'Đã tắt'};
    const rows=[['Tên user','Hạn sử dụng','Trạng thái','Server']];
    for(const client of clients) {
      const status=client.status||'active';
      rows.push([String(client.name??''),expiry(client.expires_at),client.source_present===false?'Đã xóa':(Object.hasOwn(statuses,status)?statuses[status]:status),String(client.serverName??'')]);
    }
    const cells=rows.map((row,index)=>{
      const number=index+1;
      return '<row r="'+number+'">'+row.map((value,column)=>{
        const ref='ABCD'[column]+number;
        return typeof value==='number'
          ? '<c r="'+ref+'" s="1"><v>'+value+'</v></c>'
          : '<c r="'+ref+'" t="inlineStr"><is><t xml:space="preserve">'+xmlText(value)+'</t></is></c>';
      }).join('')+'</row>';
    }).join('');
    return zip({
      '[Content_Types].xml': '<Types xmlns="'+pkg+'/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="'+mime.replace('.sheet','.sheet.main+xml')+'"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
      '_rels/.rels': '<Relationships xmlns="'+pkg+'/relationships"><Relationship Id="rId1" Type="'+office+'/officeDocument" Target="xl/workbook.xml"/></Relationships>',
      'xl/workbook.xml': '<workbook xmlns="'+main+'" xmlns:r="'+office+'"><bookViews><workbookView/></bookViews><sheets><sheet name="Users" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships xmlns="'+pkg+'/relationships"><Relationship Id="rId1" Type="'+office+'/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="'+office+'/styles" Target="styles.xml"/></Relationships>',
      'xl/styles.xml': '<styleSheet xmlns="'+main+'"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy hh:mm"/></numFmts><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf xfId="0"/><xf xfId="0" numFmtId="164" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>',
      'xl/worksheets/sheet1.xml': '<worksheet xmlns="'+main+'"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="4" width="24" customWidth="1"/></cols><sheetData>'+cells+'</sheetData><autoFilter ref="A1:D'+rows.length+'"/></worksheet>'
    });
  }
  return {create};
})();
