const fields=["name","sku","category","subCategory","hsnCode","unit","packingUnit","brand","brandName"];
const normalize=value=>String(value??"").normalize("NFKD").replace(/\p{M}/gu,"").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();

// Index once per catalogue load; typing only searches prepared strings.
export function indexPriceListProducts(rows) {
  return rows.map(row=>{
    const values=fields.map(field=>row[field]).filter(value=>typeof value==="string"||typeof value==="number").map(normalize).filter(Boolean);
    return {row,values,compact:values.map(value=>value.replaceAll(" ",""))};
  });
}

export function searchPriceList(index,query="") {
  const terms=[];
  for (const match of String(query).matchAll(/(-?)(?:"([^"]*)"|(\S+))/g)) {
    const value=normalize(match[2]??match[3]);
    if (!value) continue;
    for (const term of match[2]!==undefined?[value]:value.split(" ")) {
      terms.push({value:term,compact:term.replaceAll(" ",""),exclude:match[1]==="-",phrase:match[2]!==undefined});
    }
  }
  return index.filter(entry=>terms.every(term=>{
    const matches=entry.values.some(value=>value.includes(term.value))||(!term.phrase&&entry.compact.some(value=>value.includes(term.compact)));
    return term.exclude?!matches:matches;
  })).map(entry=>entry.row);
}
