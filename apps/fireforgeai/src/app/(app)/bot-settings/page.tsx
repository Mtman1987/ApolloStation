'use client';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { PlaceHolderImages } from '@/lib/placeholder-images';

export default function BotSettingsPage() {
    const userAvatar = PlaceHolderImages.find(img => img.id === 'user-avatar');

  return (
    <div className="space-y-8">
      <h1 className="text-3xl font-bold font-headline tracking-tight">Bot Settings</h1>

      <Tabs defaultValue="general" className="w-full">
        <TabsList className="grid w-full grid-cols-3">
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="platforms">Platforms</TabsTrigger>
          <TabsTrigger value="voice-avatar">Voice & Avatar</TabsTrigger>
        </TabsList>
        <TabsContent value="general">
          <Card>
            <CardHeader>
              <CardTitle className='font-headline'>General Settings</CardTitle>
              <CardDescription>Configure the basic settings for your bot.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="space-y-2">
                <Label htmlFor="bot-name">Bot Name</Label>
                <Input id="bot-name" placeholder="StreamVerseBot" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="bot-persona">Bot Persona</Label>
                <Textarea id="bot-persona" placeholder="A friendly and helpful assistant for the stream." rows={4} />
                 <p className="text-sm text-muted-foreground">
                    Describe how your bot should act. This will influence its responses.
                </p>
              </div>
              <div className="flex items-center space-x-2">
                <Switch id="persistent-memory" />
                <Label htmlFor="persistent-memory">Enable Persistent Memory</Label>
              </div>
            </CardContent>
            <CardFooter>
              <Button>Save Changes</Button>
            </CardFooter>
          </Card>
        </TabsContent>
        <TabsContent value="platforms">
          <Card>
            <CardHeader>
              <CardTitle className='font-headline'>Platform Integrations</CardTitle>
              <CardDescription>Connect your bot to Twitch and Discord.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-8">
              <div className="space-y-4">
                <h3 className="font-semibold text-lg">Twitch</h3>
                <div className="space-y-2">
                  <Label htmlFor="twitch-channel">Twitch Channel</Label>
                  <Input id="twitch-channel" placeholder="your_twitch_username" />
                </div>
                <Button>Connect to Twitch</Button>
              </div>
              <div className="space-y-4">
                <h3 className="font-semibold text-lg">Discord</h3>
                <div className="space-y-2">
                  <Label htmlFor="discord-server">Discord Server ID</Label>
                  <Input id="discord-server" placeholder="your_server_id" />
                </div>
                <Button>Connect to Discord</Button>
              </div>
            </CardContent>
            <CardFooter>
                <Button>Save Connections</Button>
            </CardFooter>
          </Card>
        </TabsContent>
        <TabsContent value="voice-avatar">
          <Card>
            <CardHeader>
              <CardTitle className='font-headline'>Voice & Avatar</CardTitle>
              <CardDescription>Customize your bot's appearance and voice.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
                <div className="space-y-4">
                    <Label>Bot Avatar</Label>
                    <div className='flex items-center gap-4'>
                         <Avatar className="h-20 w-20">
                            <AvatarImage src={userAvatar?.imageUrl} alt="Bot Avatar" data-ai-hint={userAvatar?.imageHint}/>
                            <AvatarFallback>BOT</AvatarFallback>
                        </Avatar>
                        <Button variant="outline" >Upload New Avatar</Button>
                    </div>
                </div>
              <div className="flex items-center space-x-2">
                <Switch id="tts-enabled" />
                <Label htmlFor="tts-enabled">Enable Text-to-Speech (TTS)</Label>
              </div>
              <div className="flex items-center space-x-2">
                <Switch id="sst-enabled" />
                <Label htmlFor="sst-enabled">Enable Speech-to-Text (SST)</Label>
              </div>
            </CardContent>
            <CardFooter>
              <Button>Save Voice & Avatar</Button>
            </CardFooter>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
