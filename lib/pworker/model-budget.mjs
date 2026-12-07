// Provider/model capabilities are configuration data, never task-specific rules.
export function modelBudget(config,tier,request={}){
 const entry=config.tiers?.[tier]?.[0];
 const provider=entry?.upstream??entry?.provider,model=entry?.model;
 const limits=config.providers?.[provider]?.modelLimits?.[model];
 if(!limits)return null;
 const positive=(value,name)=>{if(!Number.isSafeInteger(value)||value<1)throw Error(`Invalid model ${name} for ${provider}/${model}`);return value;};
 const contextTokens=positive(limits.contextTokens,'contextTokens');
 const maxOutputTokens=positive(limits.maxOutputTokens,'maxOutputTokens');
 const requested=request.maxTokens??config.taskExecution?.request?.maxTokens??limits.defaultOutputTokens??maxOutputTokens;
 const outputReserveTokens=positive(requested,'output token reserve');
 if(outputReserveTokens>maxOutputTokens||outputReserveTokens>=contextTokens)throw Error(`Requested output budget exceeds model limits for ${provider}/${model}`);
 const charsPerToken=limits.charsPerToken??DEFAULT_CHARS_PER_TOKEN;
 if(!(Number.isFinite(charsPerToken)&&charsPerToken>=1&&charsPerToken<=8))throw Error(`Invalid model charsPerToken for ${provider}/${model}`);
 return {provider,model,contextTokens,maxOutputTokens,outputReserveTokens,inputBudgetTokens:contextTokens-outputReserveTokens,charsPerToken,source:limits.source??null,verifiedAt:limits.verifiedAt??null};
}
/** Characters of a run of ASCII letters and digits per token, by default: below the ~4 of English text with BPE tokenizers, so an overestimate. */
export const DEFAULT_CHARS_PER_TOKEN=3;
/**
 * An estimate of the tokens of a prompt that errs on the high side, without a tokenizer: a run of ASCII letters and digits counts
 * one token per `charsPerToken` characters (rounded up), each other visible ASCII character (punctuation, a JSON quote or brace) one
 * token, a line break one token, other whitespace nothing (BPE joins a space to the next word), each non-ASCII character one token
 * (accented letters and CJK characters are one or two tokens of the bytes; this is the upper end for most text). Plus 64 tokens of
 * message overhead (roles, the chat template). Model limits are tokens: this replaces the earlier bound by UTF-8 bytes, which was
 * three to four times too large for English text and so cut batches short.
 */
export function estimateTokens(prompt,charsPerToken=DEFAULT_CHARS_PER_TOKEN){
 const text=String(prompt??'');let tokens=64,run=0;
 for(let i=0;i<text.length;i++){
  const c=text.charCodeAt(i);
  if((c>=48&&c<=57)||(c>=65&&c<=90)||(c>=97&&c<=122)){run++;continue;}
  if(run){tokens+=Math.ceil(run/charsPerToken);run=0;}
  if(c===10)tokens++;
  else if(c===32||c===9||c===13)continue;
  else if(c>=0xD800&&c<=0xDBFF){tokens++;i++;}
  else tokens++;
 }
 if(run)tokens+=Math.ceil(run/charsPerToken);
 return tokens;
}
/** The estimate of `prompt` for a model budget (its charsPerToken). */
export const conservativeTokens=(prompt,budget=null)=>estimateTokens(prompt,budget?.charsPerToken??DEFAULT_CHARS_PER_TOKEN);
