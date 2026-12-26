'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CodeBlock } from '@/components/code-block';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Bug, Loader2, Send, Wand2, RefreshCw } from 'lucide-react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { PlaceHolderImages } from '@/lib/placeholder-images';
import { Badge } from '@/components/ui/badge';
import Link from 'next/link';
import Image from 'next/image';
import { FormEvent, useState, useRef, useEffect, useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { getBotResponse, getScriptReview, applyScriptFix, type ChatMessage, type ScriptReviewState, type ApplyFixState } from './actions';
import { useToast } from '@/hooks/use-toast';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import type { Game } from '@/lib/game-utils';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';

const initialMessages: ChatMessage[] = [
  { user: 'StreamVerseBot', message: 'The chat simulator is ready. Type a command like !start to test the game script.', isBot: true },
];

function SubmitReviewButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending} className="w-full">
      {pending ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
      ) : (
        <Bug className="mr-2 h-4 w-4" />
      )}
      Review Script
    </Button>
  );
}

function RerunSuggestionButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="ghost" size="sm" disabled={pending}>
      {pending ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
      ) : (
        <RefreshCw className="mr-2 h-4 w-4" />
      )}
      Suggest Different Solution
    </Button>
  );
}

function ApplyFixButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending}>
      {pending ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
      ) : (
        <Wand2 className="mr-2 h-4 w-4" />
      )}
      Implement Suggested Changes
    </Button>
  );
}

export default function GameDetailsClientPage({ game: initialGame }: { game: Game }) {
  const [game, setGame] = useState(initialGame);
  const chatContainerRef = useRef<HTMLDivElement>(null);

  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages);
  const [inputValue, setInputValue] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  const [reviewState, reviewDispatch, isReviewPending] = useActionState<ScriptReviewState, FormData>(getScriptReview, {});
  
  const handleApplyFix = async (formData: FormData) => {
    const result = await applyScriptFix(formData);
    if (result.success && reviewState.fixedScript) {
      setGame(prevGame => ({ ...prevGame, script: reviewState.fixedScript! }));
      toast({
          title: 'Script Updated!',
          description: 'The suggested fixes have been applied to your script.',
      });
    } else if (result.error) {
       toast({
            variant: 'destructive',
            title: 'Error Applying Fix',
            description: result.error,
        });
    }
  };

  const [showReviewSuggestion, setShowReviewSuggestion] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    if (chatContainerRef.current) {
      chatContainerRef.current.scrollTop = chatContainerRef.current.scrollHeight;
    }
  }, [messages]);
  
  useEffect(() => {
    if (reviewState?.error) {
      toast({
        variant: 'destructive',
        title: 'Error reviewing script',
        description: reviewState.error,
      });
    } else if (reviewState?.concerns) {
      if (reviewState.concerns.length > 0) {
        toast({
            title: 'Script Review Complete',
            description: 'The AI has provided feedback and a suggested fix below.',
        });
      } else {
        toast({
            title: 'Script Review Complete',
            description: 'No issues found! Your script looks solid.',
        });
      }
    }
  }, [reviewState, toast]);

  if (!game) {
    return null; // Should be handled by the parent server component with notFound()
  }
  
  const botAvatar = PlaceHolderImages.find(img => img.id === 'user-avatar');

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!inputValue.trim() || isLoading) return;

    setShowReviewSuggestion(false);
    const simulationUserName = 'ChatUser';

    const userMessage: ChatMessage = {
      user: simulationUserName,
      message: inputValue,
      avatar: `https://picsum.photos/seed/${simulationUserName}/40/40`,
    };

    const newMessages = [...messages, userMessage];
    setMessages(newMessages);
    setInputValue('');
    setIsLoading(true);

    const botResponse = await getBotResponse(game.script, newMessages, simulationUserName, inputValue);

    if (botResponse) {
        const botResponses = botResponse.split('\n');
        const botMessages: ChatMessage[] = botResponses.map(res => ({
            user: 'StreamVerseBot',
            message: res,
            isBot: true,
        }));
        setMessages(prev => [...prev, ...botMessages]);
    } else {
        setShowReviewSuggestion(true);
    }
    setIsLoading(false);
  }

  return (
    <div className="space-y-8">
      <h1 className="text-3xl font-bold font-headline tracking-tight">{game.name}</h1>

      <Tabs defaultValue="simulator">
        <TabsList className="grid w-full grid-cols-4">
          <TabsTrigger value="script">Script</TabsTrigger>
          <TabsTrigger value="simulator">Chat Simulator</TabsTrigger>
          <TabsTrigger value="overlay">Live Overlay</TabsTrigger>
          <TabsTrigger value="how-it-works">How It Works</TabsTrigger>
        </TabsList>
        <TabsContent value="script">
          <div className="grid gap-6 lg:grid-cols-2">
            <div>
              <Card>
                <CardHeader>
                  <CardTitle className="font-headline">Game Script</CardTitle>
                  <CardDescription>
                    This is the script that powers your game. You can generate this using the AI Coder.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {game.script ? (
                    <CodeBlock code={game.script} />
                  ) : (
                    <div className="text-center text-muted-foreground py-12">
                      No script has been created for this game yet.
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
            <div>
              <Card>
                <CardHeader>
                  <CardTitle className="font-headline flex items-center gap-2">
                    <Bug className="w-5 h-5 text-primary" />
                    AI Script Debugger
                  </CardTitle>
                  <CardDescription>
                    Have the AI review your script for bugs and suggest fixes. You can then choose to apply them.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <form action={reviewDispatch}>
                    <input type="hidden" name="script" value={game.script || ''} />
                    <SubmitReviewButton />
                  </form>
                  
                  {(reviewState?.concerns || isReviewPending) && (
                    <div className="mt-6 space-y-4">
                      <h4 className="font-semibold">AI Feedback:</h4>
                      {isReviewPending ? (
                         <div className="flex items-center gap-2 text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" />
                            <span>Analyzing script...</span>
                        </div>
                      ) : reviewState.concerns && reviewState.concerns.length > 0 ? (
                        <>
                          <Accordion type="single" collapsible className="w-full">
                            {reviewState.concerns.map((concern, index) => (
                                <AccordionItem value={`item-${index}`} key={index}>
                                    <AccordionTrigger>{concern.title}</AccordionTrigger>
                                    <AccordionContent>
                                        <div className="prose prose-sm dark:prose-invert max-w-none text-muted-foreground whitespace-pre-wrap break-words p-4" dangerouslySetInnerHTML={{ __html: concern.explanation.replace(/\n/g, '<br />') }} />
                                        <form action={reviewDispatch}>
                                            <input type="hidden" name="script" value={game.script || ''} />
                                            <input type="hidden" name="rejectedConcern" value={concern.explanation} />
                                            <RerunSuggestionButton />
                                        </form>
                                    </AccordionContent>
                                </AccordionItem>
                            ))}
                          </Accordion>

                          {reviewState.fixedScript && (
                            <div className="space-y-4 mt-4">
                              <div className="flex justify-between items-center">
                                <h4 className="font-semibold">Suggested Fix:</h4>
                              </div>
                              <CodeBlock code={reviewState.fixedScript} />
                              
                              <form action={handleApplyFix}>
                                <input type="hidden" name="fixedScript" value={reviewState.fixedScript} />
                                <input type="hidden" name="gameSlug" value={game.slug} />
                                <ApplyFixButton />
                              </form>
                            </div>
                          )}
                        </>
                      ) : reviewState.concerns && reviewState.concerns.length === 0 ? (
                        <div className="prose prose-sm dark:prose-invert max-w-none text-muted-foreground rounded-md border p-4 bg-muted/20 min-h-[100px]">
                          No issues found. The script looks solid!
                        </div>
                      ) : null }
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          </div>
        </TabsContent>
        <TabsContent value="simulator">
          <Card>
            <CardHeader>
              <CardTitle className="font-headline">Chat Simulator</CardTitle>
              <CardDescription>
                Test your game script by simulating chat messages here. The bot's responses are AI-generated based on your script. Platform actions (like showing an overlay) are simulated and will appear as <code>[BOT ACTION]</code> messages.
              </CardDescription>
            </CardHeader>
            <CardContent>
                <div ref={chatContainerRef} className="h-[400px] overflow-y-auto rounded-md border p-4 space-y-4 mb-4 bg-muted/20 scroll-smooth">
                    {messages.map((msg, index) => (
                        <div key={index} className={`flex items-start gap-3 ${msg.isBot ? '' : ''}`}>
                             <Avatar className="h-8 w-8 border">
                                <AvatarImage src={msg.isBot ? botAvatar?.imageUrl : msg.avatar} alt={msg.user} />
                                <AvatarFallback>{msg.user.substring(0, 2)}</AvatarFallback>
                            </Avatar>
                            <div className='flex-1'>
                                <p className='font-semibold text-sm'>
                                    {msg.user}
                                    {msg.isBot && <Badge className='ml-2 text-xs'>Bot</Badge>}
                                </p>
                                <div className="text-muted-foreground whitespace-pre-wrap break-words">{msg.message}</div>
                            </div>
                        </div>
                    ))}
                    {isLoading && (
                      <div className="flex items-center gap-3 animate-pulse">
                        <Avatar className="h-8 w-8 border">
                          <AvatarImage src={botAvatar?.imageUrl} alt="Bot" />
                          <AvatarFallback>BOT</AvatarFallback>
                        </Avatar>
                        <div className="flex-1 space-y-2">
                           <p className='font-semibold text-sm'>StreamVerseBot <Badge className='ml-2 text-xs'>Bot</Badge></p>
                           <div className="h-4 w-2/3 rounded bg-muted-foreground/30"></div>
                        </div>
                      </div>
                    )}
                </div>
                <form onSubmit={handleSubmit} className="flex w-full items-center space-x-2">
                    <Input 
                      type="text" 
                      placeholder="Type a chat message..." 
                      value={inputValue}
                      onChange={(e) => setInputValue(e.target.value)}
                      disabled={isLoading || !game.script}
                    />
                    <Button type="submit" size="icon" disabled={isLoading || !game.script}>
                        {isLoading ? <Loader2 className="h-4 w-4 animate-spin"/> : <Send className="h-4 w-4" />}
                        <span className="sr-only">Send</span>
                    </Button>
                </form>

                {showReviewSuggestion && !isLoading && (
                  <Alert variant="destructive" className="mt-4">
                    <Bug className="h-4 w-4" />
                    <AlertTitle>The bot did not respond.</AlertTitle>
                    <AlertDescription>
                      This might be because the script doesn't handle your message, or it could be a bug.
                       You can have the AI review your script and suggest fixes.
                      <form action={reviewDispatch} className="mt-3">
                        <input type="hidden" name="script" value={game.script || ''} />
                        <input type="hidden" name="gameSlug" value={game.slug} />
                         <Button type="submit" variant="destructive" className="w-full">
                            <Bug className="mr-2 h-4 w-4" />
                            Review Script for Errors
                        </Button>
                      </form>
                    </AlertDescription>
                  </Alert>
                )}
                
                {!game.script && (
                  <p className="text-xs text-destructive mt-2">
                    A script is required to use the simulator. Please add one in the &quot;Script&quot; tab or create a new game.
                  </p>
                )}
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="overlay">
          <Card>
            <CardHeader>
              <CardTitle className="font-headline">Live Game Overlay</CardTitle>
              <CardDescription>
                This is where visual assets like maps and character sprites would be displayed on your stream overlay.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {game.assetIds && game.assetIds.length > 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {game.assetIds.map(assetId => {
                    const asset = PlaceHolderImages.find(img => img.id === assetId);
                    if (!asset) return null;
                    return (
                      <div key={asset.id} className="space-y-2">
                        <h3 className="font-semibold text-center">{asset.description}</h3>
                        <div className="aspect-video relative overflow-hidden rounded-lg border">
                          <Image
                            src={asset.imageUrl}
                            alt={asset.description}
                            fill
                            className="object-contain p-4"
                            data-ai-hint={asset.imageHint}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="text-center text-muted-foreground py-12">
                  No assets have been assigned to this game yet. You can create assets in the <strong>Content Studio</strong>.
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="how-it-works">
            <Card>
                <CardHeader>
                    <CardTitle className="font-headline">How The Game Engine Works</CardTitle>
                    <CardDescription>
                        Understand the journey of your script from creation to live execution.
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-6 prose prose-sm dark:prose-invert max-w-none text-muted-foreground">
                    <div>
                        <h3 className='font-semibold text-foreground'>1. Script Creation &amp; Activation</h3>
                        <p>
                            You start by creating a game script using the <strong>AI Coder</strong>. This script defines your game's logic. You can test it in the <strong>Chat Simulator</strong> to make sure it behaves as expected. When you're ready, you set the game to "Active". This tells the StreamVerse platform to load your script and run it for your live audience, connecting it to your Twitch chat.
                        </p>
                    </div>

                    <div>
                        <h3 className='font-semibold text-foreground'>2. Supported Triggers (Events)</h3>
                        <p>
                            Your script doesn't need to worry about connecting to Twitch. The StreamVerse platform handles that. Your script just needs to export specific functions, called "event handlers," that the platform will call when something happens on your stream. The AI is trained to write scripts using this exact structure.
                        </p>
                        <ul className='list-disc pl-6'>
                            <li><code>export async function onGameStart()</code>: Called once when you set your game to "Active". Use this to set up initial game state or send a welcome message.</li>
                            <li><code>export async function onChatMessage(user, message)</code>: Called for every single message in your Twitch chat. This is where you'll check for commands like <code>!join</code> or <code>!vote</code>.</li>
                            <li><code>export async function onUserFollow(user)</code>: Called when a new user follows your channel.</li>
                        </ul>
                    </div>

                    <div>
                        <h3 className='font-semibold text-foreground'>3. Supported Actions (Commands)</h3>
                        <p>
                            To make your script do things, you use specific, simple actions. The AI knows these and will use them correctly.
                        </p>
                        <h4 className="font-medium text-foreground/90">Send a Chat Message</h4>
                        <p>To send a message back to chat, simply have your event handler return an object with a <code>say</code> property.</p>
                        <pre className="bg-muted text-foreground p-2 rounded-md text-xs"><code>return &#123; say: "Welcome to the game!" &#125;;</code></pre>
                        
                        <h4 className="font-medium text-foreground/90 mt-4">Use Platform Services</h4>
                        <p>For more advanced actions, you use the special <code>platform</code> object. In the simulator, these are shown as <code>[BOT ACTION]</code> messages. When your game is live, the platform performs the real action.</p>
                        <ul className='list-disc pl-6'>
                            <li><code>platform.showOnOverlay(&#123; mediaUrl: '...' &#125;)</code>: Displays a video or image on your stream overlay. The URL must be a public link to the media file.</li>
                            <li><code>platform.postToDiscord(&#123; message: '...' &#125;)</code>: Posts a message to a pre-configured Discord channel. You can set this up in the Bot Settings.</li>
                        </ul>
                    </div>
                </CardContent>
            </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
