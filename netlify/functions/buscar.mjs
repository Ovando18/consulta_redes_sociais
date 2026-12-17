// Vai do @ de uma EMPRESA ao CNPJ. Chaves ficam nas variáveis de ambiente do Netlify.
const env = k => process.env[k];
const limpa = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

// dígitos verificadores (vale para CNPJ numérico e alfanumérico)
export function cnpjValido(c) {
  if (!/^[0-9A-Z]{12}\d{2}$/.test(c) || /^(.)\1+$/.test(c)) return false;
  const dv = n => {
    let s = 0, p = 2;
    for (let i = n - 1; i >= 0; i--) { s += (c.charCodeAt(i) - 48) * p; p = p === 9 ? 2 : p + 1; }
    return s % 11 < 2 ? 0 : 11 - (s % 11);
  };
  return dv(12) === +c[12] && dv(13) === +c[13];
}
export function extrairCnpjs(texto) {
  const re = /(?<![0-9A-Z])(?:[0-9A-Z]{2}\.[0-9A-Z]{3}\.[0-9A-Z]{3}\/[0-9A-Z]{4}-\d{2}|\d{14})(?![0-9A-Z])/g;
  return [...new Set((String(texto).match(re) || []).map(x => x.replace(/[./-]/g, '')).filter(cnpjValido))];
}
export const perfil = v => {
  const s = String(v ?? '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
  const h = s.split('/').pop().replace(/^@/, '');
  return /^[\w.]{3,40}$/.test(h) ? h : null;
};

// compara o @ com o nome da empresa palavra por palavra (aceita palavras extras no @)
export function nomeCombina(handle, nome) {
  const alvo = limpa(handle);
  const palavras = String(nome ?? '').split(/\s+/).map(limpa)
    .filter(p => p.length >= 3 && !['ltda', 'eireli', 'epp', 'dos', 'das'].includes(p));
  const inteiro = limpa(nome);
  if (inteiro.length > 4 && (inteiro.includes(alvo) || alvo.includes(inteiro))) return true;
  return palavras.length >= 2 && palavras.every(p => alvo.includes(p));
}

async function tavily(query) {
  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env('TAVILY_API_KEY').trim(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, max_results: 8, include_raw_content: true }),
  });
  if (!r.ok) throw new Error('Busca falhou (Tavily HTTP ' + r.status + ')');
  return (await r.json()).results || [];
}
const textoDe = p => [p.title, p.url, p.content, p.raw_content].join(' ');

// tenta a BrasilAPI e, se falhar, a Minha Receita (mesmo formato de resposta)
async function receita(cnpj) {
  const falhas = [];
  for (const [nome, base] of [['BrasilAPI', 'https://brasilapi.com.br/api/cnpj/v1/'], ['Minha Receita', 'https://minhareceita.org/']]) {
    try {
      const r = await fetch(base + cnpj, { headers: { 'User-Agent': 'painel-fiscalizacao/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(4000) });
      if (r.ok) return { d: await r.json() };
      falhas.push(nome + ' HTTP ' + r.status);
    } catch { falhas.push(nome + ' sem resposta'); }
  }
  return { d: null, falha: falhas.join(', ') };
}

export default async req => {
  if (req.method !== 'POST') return json({ erro: 'Use POST' }, 405);
  if (!env('TAVILY_API_KEY') || !env('SENHA_PAINEL')) return json({ erro: 'Configure TAVILY_API_KEY e SENHA_PAINEL no Netlify.' }, 500);
  const corpo = await req.json().catch(() => ({}));
  if (corpo.senha !== env('SENHA_PAINEL')) return json({ erro: 'Senha incorreta.' }, 401);
  const h = perfil(corpo.perfil);
  if (!h) return json({ erro: 'Informe um @ ou link de perfil válido.' }, 400);

  try {
    const nome = String(corpo.nome ?? '').trim().slice(0, 80);
    const consultas = [h + ' CNPJ', '"' + h + '" empresa instagram CNPJ endereço'];
    if (nome) consultas.push(nome + ' CNPJ');
    const paginas = (await Promise.all(consultas.map(tavily))).flat();
    const marca = new RegExp('(@|instagram\\.com/|facebook\\.com/|tiktok\\.com/@)' + h.replace(/\./g, '\\.') + '(?![\\w])', 'i');
    const achados = new Map();
    for (const p of paginas) {
      const lista = extrairCnpjs(textoDe(p));
      for (const c of lista) {
        const a = achados.get(c) || { cnpj: c, fontes: new Set(), ligado: false };
        a.fontes.add(p.url);
        // só conta como prova se a página cita o @ e um único CNPJ
        if (lista.length === 1 && marca.test(textoDe(p))) a.ligado = true;
        achados.set(c, a);
      }
    }
    const cand = [];
    const descartados = [];
    for (const a of [...achados.values()].sort((x, y) => y.ligado - x.ligado || y.fontes.size - x.fontes.size).slice(0, 15)) {
      const { d, falha } = await receita(a.cnpj);
      const parecido = !!d && [d.nome_fantasia, d.razao_social]
        .some(n => nomeCombina(h, n) || (nome && nomeCombina(nome, n)));
      if (!a.ligado && !parecido) {
        // MEI / empresário individual: o nome é de pessoa, não é listado
        const pessoal = d && (d.opcao_pelo_mei || d.codigo_natureza_juridica === 2135);
        descartados.push({ cnpj: a.cnpj, motivo: !d ? 'cadastro não consultado (' + falha + ')' : pessoal ? 'nome não combina (individual)' : 'nome não combina: ' + String(d.razao_social).replace(/\d{11}/g, '***') });
        continue;
      }
      const individual = d && (d.opcao_pelo_mei || d.codigo_natureza_juridica === 2135);
      cand.push({
        cnpj: a.cnpj,
        confianca: a.ligado ? 'Vínculo com o perfil citado na fonte' : 'Só o nome é parecido: conferir',
        fontes: [...a.fontes].slice(0, 4),
        razao: d ? String(d.razao_social).replace(/\d{11}/g, '***') : 'Cadastro não retornou: conferir na Receita',
        fantasia: d?.nome_fantasia, situacao: d?.descricao_situacao_cadastral,
        atividade: d?.cnae_fiscal_descricao, municipio: d ? d.municipio + '/' + d.uf : '',
        individual: !!individual,
        // MEI / empresário individual: contatos e endereço são da pessoa, não são exibidos
        ...(d && !individual && {
          endereco: [d.logradouro, d.numero, d.bairro, d.cep].filter(Boolean).join(', '),
          telefone: d.ddd_telefone_1, email: d.email,
          socios: (d.qsa || []).map(s => s.nome_socio + ' (' + s.qualificacao_socio + ')').join('; '),
        }),
      });
      if (cand.length === 3) break;
    }
    let contratos = [];
    const c = cand[0];
    if (c && !c.individual) {
      const r = await tavily('"' + c.razao + '" contrato extrato diário oficial');
      contratos = r.filter(p => extrairCnpjs(textoDe(p)).includes(c.cnpj) || limpa(textoDe(p)).includes(limpa(c.razao)))
        .map(p => ({ titulo: p.title, url: p.url }));
    }
    return json({ perfil: '@' + h, consulta: new Date().toISOString(), candidatos: cand, contratos, paginas: paginas.length, cnpjs: achados.size, descartados });
  } catch (e) {
    return json({ erro: e.message }, 502);
  }
};
export const config = { path: '/api/buscar' };
